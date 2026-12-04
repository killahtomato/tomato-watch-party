import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { mkdirSync, existsSync, readFileSync, readdirSync, writeFileSync, statfsSync, renameSync, unlinkSync, rmSync, statSync } from 'fs';
import { readdir, stat, copyFile } from 'fs/promises';
import { join, dirname, resolve, sep, isAbsolute } from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { logger } from './logger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '..', '.env') });

const execFileImpl = promisify(execFile);
const PROBE_TIMEOUT_MS = Number(process.env.PROBE_TIMEOUT_MS || 30000);
const execFileAsync = (file, args, options = {}) => {
  if (file === 'ffprobe' && options.timeout === undefined) {
    options = { ...options, timeout: PROBE_TIMEOUT_MS };
  }
  return execFileImpl(file, args, options);
};

const ROOT_DIR = join(__dirname, '..');
const resolveDir = (value, fallback) => (value && isAbsolute(value) ? value : join(ROOT_DIR, value || fallback));

const MOVIE_DIR = resolveDir(process.env.MOVIE_DIR, './movies');
const MUSIC_DIR = resolveDir(process.env.MUSIC_DIR, './music');
const STREAM_DIR = resolveDir(process.env.STREAM_DIR, './streams');
const DATA_DIR = resolveDir(process.env.DATA_DIR, './data');
const HQ_ONLY = !['0', 'false', 'no', 'off'].includes(String(process.env.HQ_ONLY || '').toLowerCase());

export { STREAM_DIR, DATA_DIR };

const VIDEO_EXTENSIONS = ['.mp4', '.mkv', '.avi', '.mov', '.webm', '.flv', '.wmv', '.m4v'];
const DEFAULT_QUALITY = '1080p';

let encoderConfig = { encoder: 'libx264', preset: 'ultrafast', hardware: false, vaapiDevice: null };
let encoderDetected = false;

let currentMovie = null;
let currentDuration = 0;
let currentQuality = DEFAULT_QUALITY;
let isPlaying = false;
let playbackStartTime = null;
let playbackOffset = 0;
let streamProcess = null;
let transcodeTmpPath = null;
let transcodeJobId = null;
let transcodeSeq = 0;

let lastReportedPosition = 0;
let lastReportTime = 0;

let transcoding = false;
let transcodeProgress = 0;

export const QUALITY_PRESETS = [
  { quality: '1080p', width: 1920, height: 1080, bitrate: '6M' },
  { quality: '720p', width: 1280, height: 720, bitrate: '5M' },
  { quality: '480p', width: 854, height: 480, bitrate: '2M' },
];

const QUALITY_SET = new Set(QUALITY_PRESETS.map(q => q.quality));

export function isValidQuality(quality) {
  return typeof quality === 'string' && QUALITY_SET.has(quality);
}

export function isSafeName(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  );
}

export function isSafeMovieId(movieName) {
  if (typeof movieName !== 'string' || movieName.length === 0) return false;
  if (movieName.includes('\\') || movieName.includes('\0')) return false;
  if (movieName.startsWith('/') || /^[A-Za-z]:/.test(movieName)) return false;
  const normalized = resolve(MOVIE_DIR, movieName);
  if (normalized !== MOVIE_DIR && !normalized.startsWith(MOVIE_DIR + sep)) return false;
  return movieName.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

export function movieKey(movieName) {
  return String(movieName).replace(/[\\/]+/g, '+');
}

export function decodeMovieToken(token) {
  if (typeof token !== 'string' || !token.startsWith('m_')) return null;
  const base64 = token.slice(2).replace(/-/g, '+').replace(/_/g, '/');
  try {
    const decoded = Buffer.from(base64, 'base64').toString('utf8');
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

export function safeJoin(base, ...parts) {
  const resolved = resolve(base, ...parts);
  const baseResolved = resolve(base);
  if (resolved !== baseResolved && !resolved.startsWith(baseResolved + sep)) {
    throw new Error('Path traversal detected');
  }
  return resolved;
}

let movieBroadcast = null;
let config = { showForceQualityToast: true, showAutoRaiseToast: true };
let syncInterval = null;

export function setMovieBroadcast(fn) {
  movieBroadcast = fn;
}

function startSyncBroadcast() {
  if (syncInterval) return;
  syncInterval = setInterval(() => {
    if (movieBroadcast && isPlaying) {
      movieBroadcast(getPlaybackState());
    }
  }, 2000);
}

function stopSyncBroadcast() {
  if (syncInterval) {
    clearInterval(syncInterval);
    syncInterval = null;
  }
}

async function loadConfig() {
  try {
    const raw = readFileSync(join(__dirname, '..', 'config.json'), 'utf8');
    config = { ...config, ...JSON.parse(raw) };
  } catch {}
}

async function testEncoder(encoder) {
  try {
    await execFileAsync(
      'ffmpeg',
      ['-hide_banner', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x240:rate=10', '-c:v', encoder, '-f', 'null', '-'],
      { timeout: 10000 }
    );
    return true;
  } catch {
    return false;
  }
}

async function detectEncoder() {
  if (process.env.TRANSCODE_ENCODER) {
    const enc = process.env.TRANSCODE_ENCODER;
    encoderConfig = {
      encoder: enc,
      preset: enc === 'libx264' ? 'ultrafast' : null,
      hardware: enc !== 'libx264',
      vaapiDevice: enc === 'h264_vaapi' ? '/dev/dri/renderD128' : null,
    };
    logger.info(`Transcode encoder: ${enc} (from env)`);
    return;
  }

  try {
    const { stdout } = await execFileAsync('ffmpeg', ['-hide_banner', '-encoders']);
    const available = stdout;

    const candidates = [
      { encoder: 'h264_nvenc', preset: 'p4', hardware: true, vaapiDevice: null },
      { encoder: 'h264_qsv', preset: 'veryfast', hardware: true, vaapiDevice: null },
      { encoder: 'h264_vaapi', preset: null, hardware: true, vaapiDevice: '/dev/dri/renderD128' },
    ];

    for (const candidate of candidates) {
      if (available.includes(candidate.encoder)) {
        const works = await testEncoder(candidate.encoder);
        if (works) {
          encoderConfig = candidate;
          break;
        } else {
          logger.info(`Encoder ${candidate.encoder} available but not functional, skipping`);
        }
      }
    }
  } catch (err) {
    logger.warn(`Encoder detection failed, using libx264 fallback: ${err.message}`);
  }

  logger.info(`Transcode encoder: ${encoderConfig.encoder} (hardware: ${encoderConfig.hardware})`);
}

export async function isBrowserCompatible(moviePath) {
  const ext = moviePath.slice(moviePath.lastIndexOf('.')).toLowerCase();
  if (ext !== '.mp4' && ext !== '.m4v') return false;
  try {
    const { stdout: v } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', moviePath]
    );
    const { stdout: a } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', moviePath]
    );
    return v.trim() === 'h264' && a.trim() === 'aac';
  } catch {
    return false;
  }
}

function getMetaPath(streamPath) {
  return streamPath + '.meta.json';
}

function getMeta(streamPath) {
  try {
    return JSON.parse(readFileSync(getMetaPath(streamPath), 'utf8'));
  } catch {
    return null;
  }
}

async function probeDuration(moviePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', moviePath]
    );
    return parseFloat(stdout.trim());
  } catch {
    return 0;
  }
}

export async function verifyPlayable(filePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=codec_name,width,height',
        '-show_entries', 'format=duration',
        '-of', 'json',
        filePath,
      ]
    );
    const data = JSON.parse(stdout);
    const duration = parseFloat(data?.format?.duration);
    const video = (data?.streams || [])[0];
    return (
      Number.isFinite(duration) &&
      duration > 0 &&
      Boolean(video?.codec_name) &&
      Number(video.width) > 0 &&
      Number(video.height) > 0
    );
  } catch {
    return false;
  }
}

const audioExtractInflight = new Map();

export async function probeAudioCountForPath(filePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', filePath]
    );
    return stdout.trim().split(/\r?\n/).filter(Boolean).length;
  } catch {
    return 0;
  }
}

export async function probeAudioBitrateForTrack(filePath, index) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-select_streams', `a:${index}`, '-show_entries', 'stream=bit_rate', '-of', 'default=noprint_wrappers=1:nokey=1', filePath]
    );
    const value = parseInt(stdout.trim(), 10);
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

export function matchAudioBitrate(bitsPerSecond) {
  if (!bitsPerSecond || bitsPerSecond <= 0) return '192k';
  const capped = Math.min(bitsPerSecond, 256000);
  const floored = Math.max(capped, 96000);
  return `${Math.round(floored / 1000)}k`;
}

export async function probeVideoInfo(filePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height', '-of', 'default=noprint_wrappers=1', filePath]
    );
    const values = {};
    for (const line of stdout.trim().split(/\r?\n/)) {
      const [key, value] = line.split('=');
      if (key && value) values[key] = value;
    }
    return { codec: values.codec_name || '', width: parseInt(values.width, 10) || 0, height: parseInt(values.height, 10) || 0 };
  } catch {
    return { codec: '', width: 0, height: 0 };
  }
}

export async function buildAudioRemuxArgs(inputPath, outputPath) {
  const args = ['-i', inputPath, '-map', '0:v:0'];
  const audioCount = await probeAudioCountForPath(inputPath);
  if (audioCount > 0) {
    args.push('-map', '0:a');
    const bitrate = matchAudioBitrate(await probeAudioBitrateForTrack(inputPath, 0));
    args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', bitrate);
  } else {
    args.push('-c:v', 'copy');
  }
  const subs = (await probeSubtitleStreams(inputPath)).filter((stream) => !IMAGE_SUB_CODECS.has(stream.codec));
  for (const stream of subs) args.push('-map', `0:${stream.index}`);
  if (subs.length > 0) args.push('-c:s', 'mov_text');
  args.push('-movflags', '+faststart', '-y', outputPath);
  return args;
}

export async function probeAudioTrackCount(movieName, quality) {
  return probeAudioCountForPath(getStreamPath(movieName, quality));
}

export async function ensureAudioTrack(movieName, quality, index) {
  const src = getStreamPath(movieName, quality);
  const outDir = safeJoin(STREAM_DIR, '_audio', movieKey(movieName), quality);
  const outPath = safeJoin(outDir, `track_${index}.m4a`);
  if (existsSync(outPath)) return outPath;
  if (audioExtractInflight.has(outPath)) return audioExtractInflight.get(outPath);

  const task = (async () => {
    mkdirSync(outDir, { recursive: true });
    const tmpPath = `${outPath}.tmp.m4a`;
    try { unlinkSync(tmpPath); } catch {}
    try {
      await execFileAsync('ffmpeg', [
        '-y', '-i', src,
        '-map', `0:a:${index}`,
        ...((await probeAudioCodecForTrack(src, index)) === 'aac'
          ? ['-c:a', 'copy']
          : ['-c:a', 'aac', '-b:a', '192k']),
        tmpPath,
      ]);
      renameSync(tmpPath, outPath);
    } catch (err) {
      try { unlinkSync(tmpPath); } catch {}
      throw err;
    }
    return outPath;
  })().finally(() => audioExtractInflight.delete(outPath));

  audioExtractInflight.set(outPath, task);
  return task;
}

function getFreeSpace(dir) {
  try {
    const stats = statfsSync(dir);
    return stats.bavail * stats.bsize;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function formatBytes(bytes) {
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
}

async function estimateQualityBytes(quality, duration, moviePath) {
  const preset = QUALITY_PRESETS.find(p => p.quality === quality);
  if (!preset) return 0;
  const bits = (parseFloat(preset.bitrate) * 1_000_000) + 128_000;
  let secs = duration;
  if (!secs || secs <= 0) secs = await probeDuration(moviePath);
  if (!secs || secs <= 0) {
    return preset.width >= 1920 ? 10 * 1024 ** 3 : preset.width >= 1280 ? 5 * 1024 ** 3 : 2.5 * 1024 ** 3;
  }
  return (bits / 8) * secs * 1.2;
}

function ensureDiskSpace(needed, dir = STREAM_DIR) {
  const free = getFreeSpace(dir);
  if (free < needed) {
    throw new Error(`Not enough disk space: need about ${formatBytes(needed)}, only ${formatBytes(free)} free`);
  }
}

function describeFFmpegFailure(code, stderr) {
  const text = String(stderr || '').toLowerCase();
  if (/no space left|enospc|disk full|write error/.test(text)) {
    return 'not enough disk space';
  }
  if (code === null) return 'ffmpeg was terminated';
  return `exit code ${code}`;
}

function saveMeta(streamPath, sourceStat, complete = false) {
  const metaPath = getMetaPath(streamPath);
  const tmpPath = `${metaPath}.tmp`;
  writeFileSync(tmpPath, JSON.stringify({
    sourceSize: sourceStat.size,
    sourceMtime: sourceStat.mtimeMs,
    complete,
  }));
  renameSync(tmpPath, metaPath);
}

export function clearDerivatives(movieName) {
  if (!isSafeMovieId(movieName)) return;
  const key = movieKey(movieName);
  for (const sub of ['_audio', '_subs', '_remux']) {
    const dir = safeJoin(STREAM_DIR, sub, key);
    if (!existsSync(dir)) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
      logger.info(`Cleared derived cache: ${sub}/${movieName}`);
    } catch (err) {
      logger.warn(`Failed to clear ${sub}/${movieName}: ${err.message}`);
    }
  }
}

export function isStreamReady(movieName, quality) {
  try {
    const streamPath = getStreamPath(movieName, quality);
    if (!existsSync(streamPath)) return false;
    const meta = getMeta(streamPath);
    if (!meta || !meta.complete) return false;
    const sourcePath = join(MOVIE_DIR, movieName);
    if (!existsSync(sourcePath)) return true;
    const sourceStat = statSync(sourcePath);
    return meta.sourceSize === sourceStat.size && meta.sourceMtime === sourceStat.mtimeMs;
  } catch {
    return false;
  }
}

function isCacheValid(streamPath, sourceStat) {
  const meta = getMeta(streamPath);
  if (!meta || !meta.complete) return false;
  return meta.sourceSize === sourceStat.size && meta.sourceMtime === sourceStat.mtimeMs;
}

export function getStreamPath(movieName, quality) {
  if (!isSafeMovieId(movieName)) throw new Error('Invalid movie name');
  if (!isValidQuality(quality)) throw new Error('Invalid quality');
  return safeJoin(STREAM_DIR, movieKey(movieName), quality + '.mp4');
}

export function getAvailableMasterQuality(movieName, preferredQuality) {
  const candidates = [preferredQuality, DEFAULT_QUALITY, ...QUALITY_PRESETS.map((preset) => preset.quality)];
  for (const quality of candidates) {
    if (!isValidQuality(quality)) continue;
    if (existsSync(getStreamPath(movieName, quality))) return quality;
  }
  return null;
}

export function getStreamDir(movieName) {
  if (movieName) {
    if (!isSafeMovieId(movieName)) throw new Error('Invalid movie name');
    const dir = safeJoin(STREAM_DIR, movieKey(movieName));
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    return dir;
  }
  return STREAM_DIR;
}

const REMUX_DIR = join(STREAM_DIR, '_remux');
const PREWARM_REMUX = ['1', 'true', 'yes', 'on'].includes(String(process.env.PREWARM_REMUX || '').toLowerCase());
const remuxInflight = new Map();

export function getRemuxPath(movieName, quality, audioIdx, subIdx) {
  if (!isSafeMovieId(movieName)) throw new Error('Invalid movie name');
  if (!isValidQuality(quality)) throw new Error('Invalid quality');
  if (!Number.isInteger(audioIdx) || !Number.isInteger(subIdx)) throw new Error('Invalid track index');
  return safeJoin(REMUX_DIR, movieKey(movieName), quality, `a${audioIdx}_s${subIdx}.mp4`);
}

export async function remuxForTracks(movieName, quality, audioIdx, subIdx) {
  const remuxPath = getRemuxPath(movieName, quality, audioIdx, subIdx);
  if (existsSync(remuxPath)) return remuxPath;
  if (remuxInflight.has(remuxPath)) return remuxInflight.get(remuxPath);

  const task = (async () => {
    mkdirSync(dirname(remuxPath), { recursive: true });
    const tmpPath = `${remuxPath}.tmp.mp4`;
    try { unlinkSync(tmpPath); } catch {}

    const src = getStreamPath(movieName, quality);

    const args = [
      '-i', src,
      '-map', '0:v:0',
      '-map', `0:a:${audioIdx}`,
    ];
    if (subIdx >= 0) {
      args.push('-map', `0:s:${subIdx}`);
    }
    const copyAudio = (await probeAudioCodecForTrack(src, audioIdx)) === 'aac';
    args.push('-c:v', 'copy');
    if (copyAudio) {
      args.push('-c:a', 'copy');
    } else {
      args.push('-c:a', 'aac', '-b:a', '192k');
    }
    if (subIdx >= 0) args.push('-c:s', 'copy');
    args.push('-movflags', '+faststart', '-y', tmpPath);

    try {
      await new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', args);
        let stderr = '';
        proc.stderr?.on('data', (d) => {
          stderr += d.toString();
          if (stderr.length > 20000) stderr = stderr.slice(-20000);
        });
        proc.on('exit', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-300)}`));
        });
        proc.on('error', reject);
      });
      renameSync(tmpPath, remuxPath);
    } catch (err) {
      try { unlinkSync(tmpPath); } catch {}
      throw err;
    }

    return remuxPath;
  })().finally(() => remuxInflight.delete(remuxPath));

  remuxInflight.set(remuxPath, task);
  return task;
}

export async function prewarmAudioTracks(movieName, quality) {
  if (!PREWARM_REMUX) return;
  try {
    const moviePath = join(MOVIE_DIR, movieName);
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', moviePath
    ]);
    const count = stdout.trim().split(/\r?\n/).filter(Boolean).length;
    const limit = Math.min(count, 5);
    for (let i = 1; i < limit; i++) {
      await remuxForTracks(movieName, quality, i, -1).catch(() => {});
    }
  } catch (err) {
    logger.debug(`Audio prewarm failed for ${movieName}: ${err.message}`);
  }
}

const IMAGE_SUB_CODECS = new Set(['pgssub', 'dvd_subtitle', 'vobsub', 'dvb_subtitle', 'hdmv_pgs_subtitle']);

export async function probeSubtitleStreams(filePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 's', '-show_entries', 'stream=index,codec_name', '-of', 'json', filePath]
    );
    const data = JSON.parse(stdout || '{}');
    return (data.streams || []).map((stream) => ({
      index: Number(stream.index),
      codec: String(stream.codec_name || ''),
    })).filter((stream) => Number.isInteger(stream.index));
  } catch {
    return [];
  }
}

async function probeAudioCodecForTrack(filePath, index) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-select_streams', `a:${index}`, '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', filePath]
    );
    return stdout.trim();
  } catch {
    return '';
  }
}

async function buildTranscodeArgs(moviePath, outputPath, quality) {
  const preset = QUALITY_PRESETS.find(q => q.quality === quality);
  const audioCount = await probeAudioCountForPath(moviePath);
  const textSubs = (await probeSubtitleStreams(moviePath)).filter((stream) => !IMAGE_SUB_CODECS.has(stream.codec));

  const args = ['-i', moviePath];

  args.push('-map', '0:v:0');
  if (audioCount > 0) args.push('-map', '0:a');
  for (const stream of textSubs) args.push('-map', `0:${stream.index}`);

  const useVaapi = encoderConfig.encoder === 'h264_vaapi' && Boolean(encoderConfig.vaapiDevice);
  if (encoderConfig.hardware && encoderConfig.vaapiDevice) {
    args.unshift('-vaapi_device', encoderConfig.vaapiDevice);
  }
  if (useVaapi) {
    args.unshift('-hwaccel', 'vaapi', '-hwaccel_output_format', 'vaapi');
  }

  args.push('-vf', useVaapi
    ? `scale_vaapi=w=${preset.width}:h=${preset.height}`
    : `scale=${preset.width}:${preset.height}`);
  args.push('-c:v', encoderConfig.encoder);

  if (encoderConfig.preset) {
    args.push('-preset', encoderConfig.preset);
  }
  if (!encoderConfig.hardware) {
    args.push('-tune', 'fastdecode');
  }
  if (encoderConfig.encoder === 'h264_vaapi') {
    args.push('-qp', '24');
  } else {
    args.push('-b:v', preset.bitrate);
  }
  if (audioCount > 0) args.push('-c:a', 'aac', '-b:a', '128k');
  if (textSubs.length > 0) args.push('-c:s', 'mov_text');
  args.push('-movflags', '+faststart', '-y', outputPath);

  return args;
}

function resetPlaybackState() {
  isPlaying = false;
  playbackStartTime = null;
  playbackOffset = 0;
  lastReportedPosition = 0;
  lastReportTime = 0;
  transcoding = false;
  transcodeProgress = 0;
  currentDuration = 0;
  stopSyncBroadcast();
}

function resetPlaybackKeepCache() {
  isPlaying = false;
  playbackStartTime = null;
  playbackOffset = 0;
  lastReportedPosition = 0;
  lastReportTime = 0;
  currentDuration = 0;
  stopSyncBroadcast();
}

export function updateHostPosition(position) {
  if (!isPlaying) {
    lastReportedPosition = position;
    lastReportTime = Date.now();
    return;
  }
  const serverTime = playbackOffset + (Date.now() - playbackStartTime) / 1000;
  const drift = position - serverTime;
  if (Math.abs(drift) > 1) {
    playbackStartTime = Date.now();
    playbackOffset = position;
  }
  lastReportedPosition = position;
  lastReportTime = Date.now();
}

export function getMovieDir() {
  return MOVIE_DIR;
}

export function getMusicDir() {
  return MUSIC_DIR;
}

export function getStreamDirBase() {
  return STREAM_DIR;
}

export function getDataDir() {
  return DATA_DIR;
}

function isVideoFileName(name) {
  const ext = name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.')).toLowerCase() : '';
  return VIDEO_EXTENSIONS.includes(ext);
}

function prettyName(name) {
  const ext = name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.')).toLowerCase() : '';
  return name.replace(ext, '').replace(/[._-]/g, ' ');
}

function countVideosRecursive(dir, depth = 0) {
  if (depth > 6) return 0;
  let count = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const child = join(dir, entry.name);
    if (entry.isDirectory()) count += countVideosRecursive(child, depth + 1);
    else if (entry.isFile() && isVideoFileName(entry.name)) count += 1;
  }
  return count;
}

async function buildMovieEntry(filePath, id) {
  let duration = null;
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath]
    );
    duration = Math.round(parseFloat(stdout.trim()));
  } catch {}

  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch {
    fileStat = { size: 0, mtimeMs: 0 };
  }

  const streamPath = getStreamPath(id, DEFAULT_QUALITY);
  const isCached = existsSync(streamPath) && isCacheValid(streamPath, fileStat);

  return {
    name: id,
    displayName: prettyName(id.split('/').pop()),
    size: fileStat.size,
    duration,
    cached: isCached,
    qualities: QUALITY_PRESETS.map(q => q.quality),
  };
}

export async function listMovieDir(relativeDir = '') {
  const dirPath = relativeDir ? safeJoin(MOVIE_DIR, relativeDir) : MOVIE_DIR;
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch {
    return { dir: relativeDir || '', folders: [], movies: [] };
  }

  const folders = [];
  const movies = [];

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const child = join(dirPath, entry.name);
    const childPath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const count = countVideosRecursive(child);
      if (count > 0) {
        folders.push({
          name: entry.name,
          path: childPath,
          displayName: entry.name.replace(/[._-]/g, ' '),
          count,
        });
      }
    } else if (entry.isFile() && isVideoFileName(entry.name)) {
      movies.push(await buildMovieEntry(child, childPath));
    }
  }

  folders.sort((a, b) => a.displayName.localeCompare(b.displayName));
  movies.sort((a, b) => a.displayName.localeCompare(b.displayName));
  return { dir: relativeDir || '', folders, movies };
}

export async function getMovieList() {
  return (await listMovieDir('')).movies;
}

export async function browseMovies(relativeDir = '') {
  if (typeof relativeDir !== 'string' || relativeDir.length > 2000) {
    throw new Error('Invalid directory');
  }
  if (relativeDir) safeJoin(MOVIE_DIR, relativeDir);
  return listMovieDir(relativeDir);
}

export function getPlaybackState() {
  let currentTime = 0;

  if (isPlaying) {
    if (lastReportTime > 0) {
      const elapsed = (Date.now() - lastReportTime) / 1000;
      currentTime = lastReportedPosition + elapsed;
    } else if (playbackStartTime) {
      currentTime = playbackOffset + (Date.now() - playbackStartTime) / 1000;
    }
  } else {
    currentTime = playbackOffset > 0 ? playbackOffset : lastReportedPosition;
  }

  return {
    movie: currentMovie,
    quality: currentQuality,
    duration: currentDuration,
    isPlaying,
    currentTime: Math.max(0, currentTime),
    transcoding,
    transcodeProgress,
  };
}

export function isStreamActive() {
  return currentMovie !== null;
}

export function getCurrentMovie() {
  return currentMovie;
}

export async function playMovie(movieName, quality) {
  if (!isSafeMovieId(movieName)) throw new Error('Invalid movie name');
  if (!isValidQuality(quality || DEFAULT_QUALITY)) throw new Error('Invalid quality');
  const moviePath = safeJoin(MOVIE_DIR, movieName);
  if (!existsSync(moviePath)) {
    throw new Error('Movie not found');
  }

  if (!encoderDetected) {
    await detectEncoder();
    encoderDetected = true;
  }

  const sourceStat = await stat(moviePath);
  const effectiveQuality = HQ_ONLY ? DEFAULT_QUALITY : (quality || DEFAULT_QUALITY);
  currentQuality = effectiveQuality;
  const streamPath = getStreamPath(movieName, effectiveQuality);

  if (existsSync(streamPath) && isCacheValid(streamPath, sourceStat)) {
    logger.info(`Cache hit: ${movieName}`);
    stopTranscoding();
    currentMovie = movieName;
    resetPlaybackKeepCache();
    currentDuration = await probeDuration(moviePath);
    deriveQualitiesInBackground(movieName, streamPath);
    prewarmAudioTracks(movieName, effectiveQuality);
    return getPlaybackState();
  }

  stopTranscoding();

  getStreamDir(movieName);

  const totalDuration = await probeDuration(moviePath);
  currentDuration = totalDuration || 0;

  if (await isBrowserCompatible(moviePath)) {
    ensureDiskSpace(sourceStat.size * 1.1);
    clearDerivatives(movieName);
    logger.info(`Direct copy: ${movieName} (${effectiveQuality})`);
    const copyTmpPath = `${streamPath}.tmp-copy-${++transcodeSeq}.mp4`;
    try { unlinkSync(copyTmpPath); } catch {}
    try {
      await copyFile(moviePath, copyTmpPath);
      if (!(await verifyPlayable(copyTmpPath))) throw new Error('copied file failed validation');
      try { unlinkSync(streamPath); } catch {}
      renameSync(copyTmpPath, streamPath);
    } catch (err) {
      try { unlinkSync(copyTmpPath); } catch {}
      throw err;
    }
    saveMeta(streamPath, sourceStat, true);
    currentMovie = movieName;
    resetPlaybackState();
    currentDuration = await probeDuration(moviePath);
    prewarmAudioTracks(movieName, effectiveQuality);
    return getPlaybackState();
  }

  const videoInfo = await probeVideoInfo(moviePath);
  const fastRemux = HQ_ONLY
    && effectiveQuality === DEFAULT_QUALITY
    && videoInfo.codec === 'h264'
    && videoInfo.width > 0 && videoInfo.height > 0
    && videoInfo.width <= 1920 && videoInfo.height <= 1080
    && !(await isBrowserCompatible(moviePath));

  if (fastRemux) {
    ensureDiskSpace(sourceStat.size * 1.1);
    clearDerivatives(movieName);
    logger.info(`Fast remux: ${movieName} (${effectiveQuality})`);
    const tmpPath = `${streamPath}.tmp-remux-${++transcodeSeq}.mp4`;
    try { unlinkSync(tmpPath); } catch {}
    try {
      await execFileAsync('ffmpeg', await buildAudioRemuxArgs(moviePath, tmpPath));
      if (!(await verifyPlayable(tmpPath))) throw new Error('remuxed file failed validation');
      try { unlinkSync(streamPath); } catch {}
      renameSync(tmpPath, streamPath);
    } catch (err) {
      try { unlinkSync(tmpPath); } catch {}
      throw err;
    }
    saveMeta(streamPath, sourceStat, true);
    currentMovie = movieName;
    resetPlaybackState();
    currentDuration = await probeDuration(moviePath);
    prewarmAudioTracks(movieName, effectiveQuality);
    return getPlaybackState();
  }

  ensureDiskSpace(await estimateQualityBytes(effectiveQuality, totalDuration, moviePath));
  clearDerivatives(movieName);
  logger.info(`Transcoding: ${movieName} (${effectiveQuality})`);

  saveMeta(streamPath, sourceStat, false);

  transcoding = true;
  transcodeProgress = 0;
  currentMovie = movieName;
  isPlaying = false;
  playbackStartTime = null;
  playbackOffset = 0;
  lastReportedPosition = 0;
  lastReportTime = 0;

  const jobId = ++transcodeSeq;
  stopTranscoding();
  transcodeJobId = jobId;
  const tmpPath = `${streamPath}.tmp-${jobId}.mp4`;
  transcodeTmpPath = tmpPath;
  try { unlinkSync(tmpPath); } catch {}

  try {
    const ffmpegArgs = await buildTranscodeArgs(moviePath, tmpPath, effectiveQuality);
    const jobProcess = spawn('ffmpeg', ffmpegArgs);
    streamProcess = jobProcess;

    let transcodeStderr = '';
    jobProcess.stderr?.on('data', (data) => {
      const output = data.toString();
      transcodeStderr += output;
      if (transcodeStderr.length > 20000) transcodeStderr = transcodeStderr.slice(-20000);
      const timeMatch = output.match(/time=(\d+):(\d+):(\d+)\.(\d+)/);
      if (timeMatch && totalDuration > 0) {
        const h = parseInt(timeMatch[1]);
        const m = parseInt(timeMatch[2]);
        const s = parseInt(timeMatch[3]);
        const ms = parseInt(timeMatch[4]);
        const currentSec = h * 3600 + m * 60 + s + ms / 100;
        transcodeProgress = Math.min(100, Math.round((currentSec / totalDuration) * 100));
      }
    });

    jobProcess.on('exit', async (code) => {
      if (transcodeJobId !== jobId) {
        try { unlinkSync(tmpPath); } catch {}
        return;
      }
      try {
        transcoding = false;
        if (streamProcess === jobProcess) streamProcess = null;
        if (transcodeTmpPath === tmpPath) transcodeTmpPath = null;
        if (code === 0) {
          const valid = await verifyPlayable(tmpPath);
          if (valid) {
            try { unlinkSync(streamPath); } catch {}
            renameSync(tmpPath, streamPath);
            transcodeProgress = 100;
            saveMeta(streamPath, sourceStat, true);
            deriveQualitiesInBackground(movieName, streamPath);
            prewarmAudioTracks(movieName, effectiveQuality);
          } else {
            logger.error(`Transcode output failed validation: ${movieName}`);
            try { unlinkSync(tmpPath); } catch {}
          }
        } else {
          logger.error(`Transcode failed (${describeFFmpegFailure(code, transcodeStderr)}): ${movieName}`);
          try { unlinkSync(tmpPath); } catch {}
        }
      } catch (err) {
        logger.error(`Transcode finalize failed: ${err.message}`);
        try { unlinkSync(tmpPath); } catch {}
        transcoding = false;
        if (streamProcess === jobProcess) streamProcess = null;
        if (transcodeTmpPath === tmpPath) transcodeTmpPath = null;
      }
      movieBroadcast?.(getPlaybackState());
    });

    jobProcess.on('error', (err) => {
      if (transcodeJobId !== jobId) return;
      logger.error(`Transcode error: ${err.message}`);
      transcoding = false;
      transcodeProgress = 0;
      if (streamProcess === jobProcess) streamProcess = null;
      if (transcodeTmpPath === tmpPath) transcodeTmpPath = null;
      try { unlinkSync(tmpPath); } catch {}
    });

  } catch (err) {
    transcoding = false;
    transcodeProgress = 0;
    if (transcodeJobId === jobId) transcodeJobId = null;
    try { unlinkSync(tmpPath); } catch {}
    throw new Error('Failed to start transcoding: ' + err.message);
  }

  return getPlaybackState();
}

export async function pausePlayback() {
  if (!isPlaying) return getPlaybackState();
  playbackOffset += (Date.now() - playbackStartTime) / 1000;
  lastReportedPosition = playbackOffset;
  lastReportTime = 0;
  isPlaying = false;
  playbackStartTime = null;
  stopSyncBroadcast();
  return getPlaybackState();
}

export async function resumePlayback() {
  if (isPlaying || !currentMovie) return getPlaybackState();
  isPlaying = true;
  playbackStartTime = Date.now();
  lastReportTime = Date.now();
  startSyncBroadcast();
  return getPlaybackState();
}

export async function seekPlayback(time) {
  playbackOffset = time;
  lastReportedPosition = time;
  lastReportTime = Date.now();
  if (isPlaying) {
    playbackStartTime = Date.now();
  }
  return getPlaybackState();
}

export function endPlayback() {
  stopTranscoding();
  currentMovie = null;
  resetPlaybackState();
  return getPlaybackState();
}

export async function restorePlayback({ movie, quality, isPlaying: playing = false, currentTime = 0 } = {}) {
  if (typeof movie !== 'string' || !isSafeName(movie)) throw new Error('Invalid movie name');
  const requestedQuality = isValidQuality(quality) ? quality : DEFAULT_QUALITY;
  await playMovie(movie, requestedQuality);
  const offset = Number(currentTime);
  seekPlayback(Number.isFinite(offset) && offset > 0 ? offset : 0);
  if (playing) resumePlayback();
  else pausePlayback();
  return getPlaybackState();
}

export async function changeQuality(movieName, newQuality) {
  if (movieName !== currentMovie) {
    return playMovie(movieName, newQuality);
  }
  return getPlaybackState();
}

export async function deriveQualitiesInBackground(movieName, masterPath) {
  if (HQ_ONLY) return;
  const derivations = QUALITY_PRESETS.filter(p => p.quality !== DEFAULT_QUALITY);
  const moviePath = join(MOVIE_DIR, movieName);
  const duration = await probeDuration(moviePath);
  const masterAudioCount = await probeAudioCountForPath(masterPath);
  const masterTextSubs = (await probeSubtitleStreams(masterPath)).filter((stream) => !IMAGE_SUB_CODECS.has(stream.codec));

  for (const preset of derivations) {
    const outputPath = getStreamPath(movieName, preset.quality);
    if (existsSync(outputPath)) continue;

    const needed = await estimateQualityBytes(preset.quality, duration, moviePath);
    const free = getFreeSpace(STREAM_DIR);
    if (free < needed) {
      logger.warn(`Derive skipped for ${preset.quality}: need about ${formatBytes(needed)}, only ${formatBytes(free)} free`);
      continue;
    }

    const tmpPath = `${outputPath}.tmp-derive.mp4`;
    try { unlinkSync(tmpPath); } catch {}

    const vaapi = encoderConfig.encoder === 'h264_vaapi' && Boolean(encoderConfig.vaapiDevice);
    const ffmpegArgs = [
      ...(encoderConfig.hardware && encoderConfig.vaapiDevice ? ['-vaapi_device', encoderConfig.vaapiDevice] : []),
      ...(vaapi ? ['-hwaccel', 'vaapi', '-hwaccel_output_format', 'vaapi'] : []),
      '-i', masterPath,
      '-map', '0:v:0',
      ...(masterAudioCount > 0 ? ['-map', '0:a'] : []),
      ...masterTextSubs.map((stream) => ['-map', `0:${stream.index}`]).flat(),
      '-vf', vaapi
        ? `scale_vaapi=w=${preset.width}:h=${preset.height}`
        : `scale=${preset.width}:${preset.height}`,
      '-c:v', encoderConfig.encoder,
      ...(encoderConfig.preset ? ['-preset', encoderConfig.preset] : []),
      ...(!encoderConfig.hardware ? ['-tune', 'fastdecode'] : []),
      ...(encoderConfig.encoder === 'h264_vaapi' ? ['-qp', '24'] : ['-b:v', preset.bitrate]),
      ...(masterAudioCount > 0 ? ['-c:a', 'aac', '-b:a', '128k'] : []),
      ...(masterTextSubs.length > 0 ? ['-c:s', 'mov_text'] : []),
      '-movflags', '+faststart',
      '-y', tmpPath,
    ];

    logger.info(`Deriving ${preset.quality} for ${movieName}: ffmpeg ${ffmpegArgs.join(' ')}`);

    try {
      await new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', ffmpegArgs);
        let stderr = '';
        proc.stderr?.on('data', (d) => {
          stderr += d.toString();
          if (stderr.length > 20000) stderr = stderr.slice(-20000);
        });
        proc.on('exit', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`${describeFFmpegFailure(code, stderr)}: ${stderr.slice(-200)}`));
        });
        proc.on('error', reject);
      });

      if (!(await verifyPlayable(tmpPath))) {
        try { unlinkSync(tmpPath); } catch {}
        throw new Error('derived output failed validation');
      }
      try { unlinkSync(outputPath); } catch {}
      renameSync(tmpPath, outputPath);
      const sourceStat = await stat(join(MOVIE_DIR, movieName));
      saveMeta(outputPath, sourceStat, true);
      logger.info(`Derived ${preset.quality} for ${movieName} (${stat(outputPath).size} bytes)`);
    } catch (err) {
      try { unlinkSync(tmpPath); } catch {}
      logger.error(`Derive failed: ${err.message}`);
    }
  }
}

function stopTranscoding() {
  transcodeJobId = null;
  if (streamProcess) {
    streamProcess.kill('SIGTERM');
    streamProcess = null;
  }
  if (transcodeTmpPath) {
    try { unlinkSync(transcodeTmpPath); } catch {}
    transcodeTmpPath = null;
  }
  transcoding = false;
  transcodeProgress = 0;
}

export async function initCache() {
  await loadConfig();
  if (!existsSync(STREAM_DIR)) return;
  const dirs = await readdir(STREAM_DIR);
  for (const dir of dirs) {
    if (['_audio', '_subs', '_remux', '_audio_art'].includes(dir)) continue;
    const dirPath = join(STREAM_DIR, dir);
    const dirStat = await stat(dirPath);
    if (!dirStat.isDirectory()) continue;

    const temps = (await readdir(dirPath)).filter((f) => /\.tmp[.-].*\.mp4$/.test(f));
    for (const temp of temps) {
      try { unlinkSync(join(dirPath, temp)); } catch {}
    }

    for (const preset of QUALITY_PRESETS) {
      const streamPath = join(dirPath, preset.quality + '.mp4');
      if (!existsSync(streamPath)) continue;

      if (!(await verifyPlayable(streamPath))) {
        try { unlinkSync(streamPath); } catch {}
        try { unlinkSync(getMetaPath(streamPath)); } catch {}
        logger.warn(`Invalid cache removed: ${dir}/${preset.quality}`);
        clearDerivatives(dir);
        continue;
      }

      let meta = null;
      try { meta = getMeta(streamPath); } catch {}
      const needsMeta = !meta || !meta.complete;
      if (!needsMeta) continue;

      const sourcePath = join(MOVIE_DIR, dir);
      if (existsSync(sourcePath)) {
        saveMeta(streamPath, await stat(sourcePath), true);
        logger.info(`Rebuilt cache: ${dir}/${preset.quality}`);
      }
    }
  }
}
