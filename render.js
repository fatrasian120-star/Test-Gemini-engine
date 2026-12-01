const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer');

const story = JSON.parse(fs.readFileSync('story.json', 'utf8'));
let voiceData = null;
if (fs.existsSync('public/voice_timeline.json')) {
  voiceData = JSON.parse(fs.readFileSync('public/voice_timeline.json', 'utf8'));
} else if (fs.existsSync('voice_timeline.json')) {
  voiceData = JSON.parse(fs.readFileSync('voice_timeline.json', 'utf8'));
}

const FPS = story.fps || 30;
const WIDTH = story.width || 1080;
const HEIGHT = story.height || 1920;
const SCALE = story.renderScale || 0.8;

function findIndexHtml() {
  if (fs.existsSync(path.join(__dirname, 'public/index.html'))) {
    return path.join(__dirname, 'public/index.html');
  }
  if (fs.existsSync(path.join(__dirname, 'index.html'))) {
    return path.join(__dirname, 'index.html');
  }
  return null;
}

const htmlPath = findIndexHtml();
if (!htmlPath) {
  throw new Error('File index.html tidak ditemukan (cek public/index.html atau index.html)');
}

const htmlContent = fs.readFileSync(htmlPath, 'utf8');

const server = http.createServer((req, res) => {
  const cleanUrl = decodeURIComponent(req.url.split('?')[0]);

  // Layani Three.js lokal dari node_modules agar tidak pernah gagal karena blokir CDN
  if (cleanUrl === '/three.module.js') {
    const modPath = path.join(__dirname, 'node_modules/three/build/three.module.js');
    if (fs.existsSync(modPath)) {
      const modData = fs.readFileSync(modPath);
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Length': String(modData.length),
        'Cache-Control': 'no-store',
        'Connection': 'close'
      });
      return res.end(modData);
    }
  }

  const body = Buffer.from(htmlContent, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    'Connection': 'close'
  });
  res.end(body);
});

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const browser = await puppeteer.launch({
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-webgl',
      '--ignore-gpu-blocklist'
    ]
  });

  try {
    const page = await browser.newPage();
    page.on('pageerror', err => console.error('Browser pageerror:', err.message));
    page.on('console', msg => {
      if (msg.type() === 'error') console.error('Browser console error:', msg.text());
    });

    await page.evaluateOnNewDocument(
      (storyObj, voiceObj, w, h, scale) => {
        window.__INJECTED_STORY__ = storyObj;
        window.__INJECTED_VOICE__ = voiceObj;
        window.__RENDER_OPTS__ = { render: true, w: w, h: h, scale: scale };
      },
      story,
      voiceData,
      WIDTH,
      HEIGHT,
      SCALE
    );

    await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 });
    await page.goto(`http://127.0.0.1:${port}/`, {
      waitUntil: 'domcontentloaded',
      timeout: 60000
    });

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
    console.log(`Mulai render 3D ${totalFrames} frames (${totalDuration.toFixed(1)}s @ ${FPS}fps, scale=${SCALE})...`);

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

    console.log(`Selesai! Video 3D tersimpan di output.mp4 (${((Date.now() - start) / 1000).toFixed(1)}s)`);
  } finally {
    await browser.close();
    server.close();
  }
})();