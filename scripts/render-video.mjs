// Renders a short slow-camera video from still images: each shot glides from one crop to another,
// shots cross-fade, and an optional title fades in at the end. Output is an Instagram-ready MP4.
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { createCanvas, loadImage, GlobalFonts } from '@napi-rs/canvas';
import ffmpeg from 'ffmpeg-static';

const FONT_DIR = path.resolve('node_modules/pretendard/dist/public/static');
GlobalFonts.registerFromPath(path.join(FONT_DIR, 'Pretendard-Light.otf'), 'PretendardLight');
GlobalFonts.registerFromPath(path.join(FONT_DIR, 'Pretendard-Regular.otf'), 'PretendardRegular');

const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

/**
 * @param {object} video  { width, height, fps, fade, shots: [{ file, from, to, seconds }], title?, line?, titleSeconds? }
 * @param {string} sourceDir  base folder for shot files
 * @param {string} outFile  path of the MP4 to write
 */
export async function renderVideo(video, sourceDir, outFile) {
  const { width = 1080, height = 1350, fps = 30, fade = 0.8 } = video;
  const shots = [];
  let start = 0;
  for (const s of video.shots) {
    const shot = s.type === 'grid' ? await prepareGrid(s, sourceDir, width, height) : { ...s, img: await loadImage(fs.readFileSync(path.resolve(sourceDir, s.file))) };
    shots.push({ ...shot, start, end: start + shot.seconds });
    start += shot.seconds - fade;
  }
  const total = start + fade;
  const frames = Math.round(total * fps);

  // Same logo size and place as the still slides.
  const logo = await loadImage(fs.readFileSync(path.resolve('assets', video.logo ?? 'logo-white.png')));
  const logoW = 84;
  const logoH = (logo.height * logoW) / logo.width;
  // Light footage takes ink text and a pale shade instead of white text on a dark one.
  const light = video.tone === 'light';
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const proc = spawn(ffmpeg, [
    '-y', '-loglevel', 'error',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-r', String(fps), '-i', '-',
    // A silent stereo track keeps the file within Instagram's video spec.
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
    '-shortest', '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-preset', 'slow',
    // Stone texture is noisy, so the bitrate is capped to keep files small enough for the repo.
    '-crf', '20', '-maxrate', '7M', '-bufsize', '14M',
    '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', outFile,
  ], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise((resolve, reject) => proc.on('close', (code) => (code ? reject(new Error(`ffmpeg exited ${code}`)) : resolve())));

  for (let f = 0; f < frames; f++) {
    const t = f / fps;
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#212328';
    ctx.fillRect(0, 0, width, height);
    for (const s of shots) {
      if (t < s.start || t > s.end) continue;
      const p = ease(Math.min(1, (t - s.start) / s.seconds));
      const [sx, sy, sw, sh] = s.type === 'grid' ? [] : mix(s.from, s.to, p);
      const fadeIn = s.start === 0 ? 1 : Math.min(1, (t - s.start) / fade);
      if (s.type === 'grid') {
        drawGrid(ctx, s, t - s.start, fadeIn, width, height);
        continue;
      }
      if (s.transition === 'wipe' && s.start > 0 && fadeIn < 1) {
        // The next scene slides in from the right behind a thin light edge, like a grout line.
        const x = width * (1 - ease(fadeIn));
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, 0, width - x, height);
        ctx.clip();
        ctx.globalAlpha = 1;
        ctx.drawImage(s.img, sx, sy, sw, sh, 0, 0, width, height);
        ctx.restore();
        ctx.fillStyle = 'rgba(244,242,237,0.9)';
        ctx.fillRect(x - 1, 0, 3, height);
        continue;
      }
      ctx.globalAlpha = fadeIn;
      ctx.drawImage(s.img, sx, sy, sw, sh, 0, 0, width, height);
    }
    if (video.title) {
      // The title either closes the video or opens it and leaves after titleSeconds.
      const a = video.titleAt === 'start'
        ? Math.max(0, Math.min(1, (t - 0.3) / 0.6, ((video.titleSeconds ?? 2) - t) / 0.6))
        : Math.max(0, Math.min(1, (t - (total - (video.titleSeconds ?? 2))) / 0.8));
      if (a > 0) {
        ctx.globalAlpha = a * 0.35;
        const g = ctx.createLinearGradient(0, height - 420, 0, height);
        const shade = light ? '255,255,255' : '0,0,0';
        g.addColorStop(0, `rgba(${shade},0)`);
        g.addColorStop(1, `rgba(${shade},1)`);
        ctx.fillStyle = g;
        ctx.fillRect(0, height - 420, width, 420);
        ctx.globalAlpha = a;
        ctx.fillStyle = light ? '#1d1c1a' : '#f4f2ed';
        ctx.font = '60px PretendardLight';
        ctx.fillText(video.title, 64, height - 150);
        if (video.line) {
          ctx.font = '24px PretendardRegular';
          ctx.fillText(video.line, 64, height - 100);
        }
      }
    }
    ctx.globalAlpha = 0.5;
    ctx.drawImage(logo, width - 64 - logoW, height - 56 - logoH, logoW, logoH);
    const buf = Buffer.from(ctx.getImageData(0, 0, width, height).data.buffer);
    if (!proc.stdin.write(buf)) await new Promise((resolve) => proc.stdin.once('drain', resolve));
  }
  proc.stdin.end();
  await done;
  return { seconds: total, frames };
}

// Tiles laid one by one into a floor grid, row by row from the top left, like a real installation.
// Shot: { type: 'grid', faces: [files], cols, rows, gap, stagger, drop, hold, zoom: [from, to], rotate: [deg, deg] }
// The camera starts close on the first tile and pulls back, turning, until the last tile lands.
async function prepareGrid(s, sourceDir, width, height) {
  const { cols = 3, rows = 4, gap = 6, stagger = 0.22, drop = 0.5, hold = 1 } = s;
  const tile = (width - gap * (cols - 1)) / cols;
  // Tiles are kept sharp enough for the closest zoom.
  const big = Math.ceil(tile * Math.max(1.2, (s.zoom?.[0] ?? 1) * 1.15));
  const tiles = [];
  for (let i = 0; i < cols * rows; i++) {
    const img = await loadImage(fs.readFileSync(path.resolve(sourceDir, s.faces[i % s.faces.length])));
    const c = createCanvas(big, big);
    c.getContext('2d').drawImage(img, 0, 0, big, big);
    tiles.push(c);
  }
  const top = (height - (tile * rows + gap * (rows - 1))) / 2;
  return { ...s, cols, rows, gap, stagger, drop, tile, top, tiles, seconds: cols * rows * stagger + drop + hold };
}

function drawGrid(ctx, s, lt, alpha, width, height) {
  const [z0, z1] = s.zoom ?? [1.08, 1];
  const [r0, r1] = s.rotate ?? [0, 0];
  const laying = s.tiles.length * s.stagger + s.drop;
  const k = ease(Math.min(1, lt / laying));
  const z = z0 * (z1 / z0) ** k;
  const r = ((r0 + (r1 - r0) * k) * Math.PI) / 180;
  // The view centre glides from the first tile to the middle of the frame.
  const fx = s.tile / 2 + (width / 2 - s.tile / 2) * k;
  const fy = s.top + s.tile / 2 + (height / 2 - s.top - s.tile / 2) * k;
  ctx.save();
  ctx.translate(width / 2, height / 2);
  ctx.rotate(r);
  ctx.scale(z, z);
  ctx.translate(-fx, -fy);
  s.tiles.forEach((img, i) => {
    const p = Math.max(0, Math.min(1, (lt - i * s.stagger) / s.drop));
    if (p <= 0) return;
    const e = 1 - (1 - p) ** 3;
    const col = i % s.cols;
    const row = Math.floor(i / s.cols);
    const cx = col * (s.tile + s.gap) + s.tile / 2;
    const cy = s.top + row * (s.tile + s.gap) + s.tile / 2;
    const size = s.tile * (1.14 - 0.14 * e);
    ctx.globalAlpha = alpha * Math.min(1, p * 3);
    // The shadow shrinks as the tile settles onto the floor.
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 40 * (1 - e);
    ctx.shadowOffsetY = 24 * (1 - e);
    ctx.drawImage(img, cx - size / 2, cy - size / 2, size, size);
  });
  ctx.restore();
}
