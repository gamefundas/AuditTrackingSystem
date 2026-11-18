import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import type { Sql } from "../db.js";

export interface PartitionInfo {
  name: string;
  retentionClass: number;
  from: Date;
  to: Date;
}

export interface ArchiveResult {
  uri: string;
  sha256: string;
  rowCount: number;
}

export interface Archiver {
  readonly backend: "none" | "local-fs" | "azure-blob";
  archive(sql: Sql, p: PartitionInfo): Promise<ArchiveResult>;
}

export class NoopArchiver implements Archiver {
  readonly backend = "none" as const;
  async archive(): Promise<ArchiveResult> {
    throw new Error("No archive backend configured; refusing to archive");
  }
}

/** Gzipped NDJSON of every row in the partition, in (ts, id) order. Deterministic output. */
export function archiveStream(sql: Sql, partitionName: string) {
  if (!/^audit_event_rc\d+_\d{4}_\d{2}$/.test(partitionName)) throw new Error("unexpected partition name");
  const hash = createHash("sha256");
  const stats = { rowCount: 0 };
  async function* lines() {
    const cursor = sql
      .unsafe(`SELECT row_to_json(t) AS j FROM ${partitionName} t ORDER BY ts, id`)
      .cursor(1000);
    for await (const rows of cursor) {
      for (const r of rows) {
        stats.rowCount++;
        yield JSON.stringify(r.j) + "\n";
      }
    }
  }
  const tap = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  const source = Readable.from(lines());
  const gz = createGzip();
  source.on("error", (e) => gz.destroy(e));
  gz.on("error", (e) => tap.destroy(e));
  source.pipe(gz).pipe(tap);
  return { stream: tap as Readable, result: () => ({ sha256: hash.digest("hex"), rowCount: stats.rowCount }) };
}

export class LocalFsArchiver implements Archiver {
  readonly backend = "local-fs" as const;
  constructor(private readonly dir: string) {}
  async archive(sql: Sql, p: PartitionInfo): Promise<ArchiveResult> {
    await mkdir(this.dir, { recursive: true });
    const file = path.join(this.dir, `${p.name}.ndjson.gz`);
    const { stream, result } = archiveStream(sql, p.name);
    await pipeline(stream, createWriteStream(file));
    return { uri: `file://${file}`, ...result() };
  }
}

export class AzureBlobArchiver implements Archiver {
  readonly backend = "azure-blob" as const;
  constructor(
    private readonly accountUrl: string,
    private readonly container: string,
  ) {}

  async archive(sql: Sql, p: PartitionInfo): Promise<ArchiveResult> {
    const { BlobServiceClient } = await import("@azure/storage-blob");
    const { DefaultAzureCredential } = await import("@azure/identity");
    const client = new BlobServiceClient(this.accountUrl, new DefaultAzureCredential());
    const blob = client.getContainerClient(this.container).getBlockBlobClient(`audit-archive/${p.name}.ndjson.gz`);

    const [{ n }] = (await sql.unsafe(`SELECT count(*)::bigint AS n FROM ${p.name}`)) as unknown as [{ n: string }];
    const expected = Number(n);

    if (await blob.exists()) {
      // Blobs are meant to be immutable: never overwrite. Accept a previous complete upload.
      const props = await blob.getProperties();
      if (Number(props.metadata?.rowcount) === expected && props.metadata?.sha256) {
        return { uri: blob.url, sha256: props.metadata.sha256, rowCount: expected };
      }
      throw new Error(`blob ${blob.url} exists but does not match partition (rows ${props.metadata?.rowcount} vs ${expected})`);
    }

    const { stream, result } = archiveStream(sql, p.name);
    await blob.uploadStream(stream, 8 * 1024 * 1024, 4, {
      blobHTTPHeaders: { blobContentType: "application/gzip" },
    });
    const r = result();
    await blob.setMetadata({ sha256: r.sha256, rowcount: String(r.rowCount) });
    return { uri: blob.url, ...r };
  }
}

export function createArchiver(cfg: {
  AUDIT_ARCHIVE_BACKEND: "none" | "local-fs" | "azure-blob";
  AUDIT_ARCHIVE_LOCAL_DIR?: string | undefined;
  AUDIT_ARCHIVE_BLOB_ACCOUNT_URL?: string | undefined;
  AUDIT_ARCHIVE_BLOB_CONTAINER?: string | undefined;
}): Archiver {
  switch (cfg.AUDIT_ARCHIVE_BACKEND) {
    case "local-fs":
      if (!cfg.AUDIT_ARCHIVE_LOCAL_DIR) throw new Error("AUDIT_ARCHIVE_LOCAL_DIR is required for local-fs");
      return new LocalFsArchiver(cfg.AUDIT_ARCHIVE_LOCAL_DIR);
    case "azure-blob":
      if (!cfg.AUDIT_ARCHIVE_BLOB_ACCOUNT_URL || !cfg.AUDIT_ARCHIVE_BLOB_CONTAINER) {
        throw new Error("AUDIT_ARCHIVE_BLOB_ACCOUNT_URL and AUDIT_ARCHIVE_BLOB_CONTAINER are required for azure-blob");
      }
      return new AzureBlobArchiver(cfg.AUDIT_ARCHIVE_BLOB_ACCOUNT_URL, cfg.AUDIT_ARCHIVE_BLOB_CONTAINER);
    default:
      return new NoopArchiver();
  }
}
