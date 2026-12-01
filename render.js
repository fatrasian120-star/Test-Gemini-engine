const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer');

const story = JSON.parse(fs.readFileSync('story.json', 'utf8'));
const FPS = story.fps || 30;
const WIDTH = story.width || 1080;
const HEIGHT = story.height || 1920;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4'
};

const server = http.createServer((req, res) => {
  const cleanUrl = decodeURIComponent(req.url.split('?')[0]);
  const relPath = cleanUrl === '/' ? 'public/index.html' : cleanUrl.replace(/^\/+/, '');
  const resolved = path.resolve(__dirname, relPath);
  const rootDir = path.resolve(__dirname);

  if (!resolved.startsWith(rootDir) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    res.writeHead(404, { 'Content-Length': '9', 'Connection': 'close' });
    return res.end('Not found');
  }

  const ext = path.extname(resolved).toLowerCase();
  const data = fs.readFileSync(resolved);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Content-Length': String(data.length),
    'Cache-Control': 'no-store',
    'Connection': 'close'
  });
  res.end(data);
});

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const browser = await puppeteer.launch({
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage'
    ]
  });

  try {
    const page = await browser.newPage();
    page.on('pageerror', err => console.error('Browser pageerror:', err.message));
    page.on('requestfailed', req => console.error('Request failed:', req.url(), req.failure() && req.failure().errorText));
    page.on('console', msg => {
      if (msg.type() === 'error') console.error('Browser console error:', msg.text());
    });

    await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 });
    await page.goto(
      `http://127.0.0.1:${port}/public/index.html?render=1&w=${WIDTH}&h=${HEIGHT}`,
      { waitUntil: 'domcontentloaded', timeout: 60000 }
    );

    await page.waitForFunction(
      () => (typeof window.__TOTAL_DURATION__ === 'number' && window.__TOTAL_DURATION__ > 0) || Boolean(window.__RENDER_ERROR__),
      { timeout: 60000 }
    );

    const renderErr = await page.evaluate(() => window.__RENDER_ERROR__);
    if (renderErr) {
      throw new Error(`Error di dalam index.html: ${renderErr}`);
    }

    const rawDuration = await page.evaluate(() => window.__TOTAL_DURATION__);
    const totalDuration = Number(rawDuration) > 0 ? Number(rawDuration) : 12;
    const totalFrames = Math.max(1, Math.ceil(totalDuration * FPS));
    console.log(`Mulai render ${totalFrames} frames (${totalDuration.toFixed(1)}s @ ${FPS}fps)...`);

    const hasAudio = fs.existsSync('narration.m4a');
    const ffmpegArgs = [
      '-y',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-r', String(FPS),
      '-i', '-'
    ];
    if (hasAudio) {
      ffmpegArgs.push('-i', 'narration.m4a', '-c:a', 'copy', '-shortest');
    }
    ffmpegArgs.push(
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '20',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      'output.mp4'
    );

    const ffmpeg = spawn('ffmpeg', ffmpegArgs);
    ffmpeg.stderr.on('data', () => {});

    const start = Date.now();
    for (let i = 0; i < totalFrames; i++) {
      const t = i / FPS;
      const dataUrl = await page.evaluate((time) => window.__RENDER_FRAME__(time), t);
      const base64 = String(dataUrl || '').split(',')[1];
      if (!base64) throw new Error(`Frame ${i} kosong`);
      const buf = Buffer.from(base64, 'base64');

      if (!ffmpeg.stdin.write(buf)) {
        await new Promise(r => ffmpeg.stdin.once('drain', r));
      }

      if ((i + 1) % 30 === 0 || i === totalFrames - 1) {
        const elapsed = ((Date.now() - start) / 1000).toFixed(1);
        console.log(`Progress: ${i + 1}/${totalFrames} frames (${elapsed}s)`);
      }
    }

    ffmpeg.stdin.end();
    await new Promise((resolve, reject) => {
      ffmpeg.on('close', code => (code === 0 ? resolve() : reject(new Error(`FFmpeg exit ${code}`))));
    });

    console.log(`Selesai! Video tersimpan di output.mp4 (${((Date.now() - start) / 1000).toFixed(1)}s)`);
  } finally {
    await browser.close();
    server.close();
  }
})();