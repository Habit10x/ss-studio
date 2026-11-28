// Central configuration: paths, ports, limits. Everything can be overridden by env vars.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = (...p) => path.join(ROOT, ...p);

export const DIRS = {
  root: ROOT,
  data: process.env.STUDIO_DATA_DIR || dir('data'),
  outputs: process.env.STUDIO_OUTPUT_DIR || dir('outputs'),
  inputs: dir('inputs'),
  seed: dir('seed'),
  samples: dir('samples'),
  public: dir('public'),
  composition: dir('composition'),
  shared: dir('shared'),
};
DIRS.templates = path.join(DIRS.data, 'templates');
DIRS.assets = path.join(DIRS.data, 'assets');
DIRS.jobs = path.join(DIRS.data, 'jobs');
DIRS.batches = path.join(DIRS.data, 'batches');

export const BIN = {
  ffmpeg: process.env.FFMPEG_PATH || 'ffmpeg',
  ffprobe: process.env.FFPROBE_PATH || 'ffprobe',
};

export const VIDEO = { width: 1080, height: 1920, fps: 30, crf: 20, previewWidth: 360, previewHeight: 640 };

export const HOST = '127.0.0.1';
export const PORTS = {
  admin: Number(process.env.PORT || 3000),
  composition: Number(process.env.COMPOSITION_PORT || 3001),
};

export const LIMITS = {
  maxVideoBytes: Number(process.env.MAX_VIDEO_BYTES || 2 * 1024 ** 3),
  maxAudioBytes: 200 * 1024 ** 2,
  maxImageBytes: 25 * 1024 ** 2,
  maxFontBytes: 10 * 1024 ** 2,
  maxCsvBytes: 10 * 1024 ** 2,
  maxSourceSeconds: Number(process.env.MAX_SOURCE_SECONDS || 180),
  maxTotalSeconds: Number(process.env.MAX_TOTAL_SECONDS || 240),
  maxDimension: 8192,
  maxBatchRows: 500,
  renderConcurrency: Math.max(1, Number(process.env.RENDER_CONCURRENCY || 1)),
  remoteImport: (process.env.REMOTE_IMPORT || 'on') !== 'off',
  remoteImportTimeoutMs: 20000,
  remoteImportMaxRedirects: 5,
};

export const ENGINE_VERSION = '1.0.0';
