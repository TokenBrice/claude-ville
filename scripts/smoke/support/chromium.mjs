// One Chromium launcher for the browser smokes and capture tools (plan T6).
// Imported helper; not directly executable.
//
// Executable: `CLAUDEVILLE_CHROME` when set; else Playwright's bundled
// Chromium; and when that is not installed (Playwright throws "Executable
// doesn't exist"), the first system Chrome found for this platform.
// GPU flags: `gpuLaunchArgs()` picks the ANGLE backend that reaches the real
// GPU per platform (Metal on macOS, Vulkan on Linux).
import fs from 'node:fs';
import { chromium } from 'playwright';

const CHROME_ENV = 'CLAUDEVILLE_CHROME';

const SYSTEM_CHROME = Object.freeze({
  linux: ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'],
  win32: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'],
});

const COMMON_GPU_ARGS = ['--ignore-gpu-blocklist', '--enable-gpu-rasterization'];

/** Flags that give headless Chromium a hardware WebGL2/WebGPU adapter on this platform. */
export function gpuLaunchArgs(platform = process.platform, env = process.env) {
  if (platform === 'darwin') return ['--use-angle=metal', ...COMMON_GPU_ARGS];
  // Headed Linux/NVIDIA can disable Ganesh Vulkan while keeping ANGLE Vulkan.
  if (platform === 'linux' && env.CLAUDEVILLE_DISABLE_GANESH_VULKAN === '1') {
    return ['--use-angle=vulkan', '--disable-features=Vulkan', '--enable-unsafe-webgpu', ...COMMON_GPU_ARGS];
  }
  // Without Vulkan ANGLE, Linux headless falls back to SwiftShader (the
  // Canvas world) and has no WebGPU adapter.
  if (platform === 'linux') return ['--use-angle=vulkan', '--enable-features=Vulkan', '--enable-unsafe-webgpu', ...COMMON_GPU_ARGS];
  return [...COMMON_GPU_ARGS];
}

/** The first existing system Chrome for `platform`, or null. */
export function systemChromePath({ platform = process.platform, exists = fs.existsSync } = {}) {
  return (SYSTEM_CHROME[platform] || []).find(candidate => exists(candidate)) || null;
}

function isMissingExecutable(error) {
  return /Executable doesn't exist|browserType\.launch: .*not found/i.test(String(error?.message || error));
}

/**
 * Wait until the GPU process keeps a WebGL2 context. Headless Chrome with the
 * Vulkan flags can fail its first window surface ("Failed to initialize vulkan
 * surface") and drop every context made just before, which a harness then
 * reads as "GPU world framebuffer is incomplete". Call once after launching.
 */
export async function settleGpu(browser, { attempts = 6 } = {}) {
  const page = await browser.newPage();
  try {
    await page.setContent('<canvas></canvas>');
    for (let attempt = 0; attempt < attempts; attempt++) {
      const held = await page.evaluate(async () => {
        const gl = document.querySelector('canvas').cloneNode();
        document.body.replaceChildren(gl);
        const context = gl.getContext('webgl2');
        if (!context) return null;
        context.clear(context.COLOR_BUFFER_BIT);
        await new Promise(resolve => setTimeout(resolve, 500));
        return !context.isContextLost();
      });
      if (held !== false) return;
    }
    throw new Error(`the GPU process lost ${attempts} WebGL2 contexts in a row`);
  } finally {
    await page.close();
  }
}

let bundledMissingFallback = null;

/** `chromium.launch(options)` with the executable resolution above. */
export async function launchChromium(options = {}) {
  const { settleGpu: shouldSettle, ...launchOptions } = options;
  const launch = async () => {
    const override = process.env[CHROME_ENV];
    if (override) {
      if (!fs.existsSync(override)) throw new Error(`${CHROME_ENV}=${override} does not exist`);
      return chromium.launch({ ...launchOptions, executablePath: override });
    }
    if (launchOptions.executablePath) return chromium.launch(launchOptions);
    if (bundledMissingFallback) return chromium.launch({ ...launchOptions, executablePath: bundledMissingFallback });
    try {
      return await chromium.launch(launchOptions);
    } catch (error) {
      if (!isMissingExecutable(error)) throw error;
      const fallback = systemChromePath();
      if (!fallback) {
        throw new Error(`Playwright's bundled Chromium is not installed and no system Chrome was found. Run \`npx playwright install chromium\` or set ${CHROME_ENV}=/path/to/chrome.\n${error.message}`);
      }
      console.warn(`[chromium] Playwright's bundled Chromium is not installed; using ${fallback} (set ${CHROME_ENV} to choose).`);
      bundledMissingFallback = fallback;
      return chromium.launch({ ...launchOptions, executablePath: fallback });
    }
  };
  const browser = await launch();
  const isLinuxVulkan = process.platform === 'linux'
    && Array.isArray(launchOptions.args)
    && launchOptions.args.includes('--use-angle=vulkan');
  if (shouldSettle ?? isLinuxVulkan) {
    try {
      await settleGpu(browser);
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
  }
  return browser;
}
