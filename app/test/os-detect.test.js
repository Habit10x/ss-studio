import test from 'node:test';
import assert from 'node:assert/strict';
import { detectOS } from '../public/os-detect.js';

const cases = [
  ['Windows Chrome', { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', uaPlatform: 'Windows' }, 'windows'],
  ['Windows Firefox (no userAgentData)', { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0' }, 'windows'],
  ['Windows 11 on ARM', { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0', uaPlatform: 'Windows' }, 'windows'],
  ['Mac Safari', { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15', maxTouchPoints: 0 }, 'mac'],
  ['Mac Chrome', { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36', uaPlatform: 'macOS' }, 'mac'],
  ['iPad posing as a Mac', { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15', maxTouchPoints: 5 }, 'mobile'],
  ['iPhone', { platform: 'iPhone', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', maxTouchPoints: 5 }, 'mobile'],
  ['Android phone', { platform: 'Linux armv81', userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36', uaPlatform: 'Android' }, 'mobile'],
  ['Linux Firefox', { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0' }, 'linux'],
  ['ChromeOS', { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36', uaPlatform: 'Chrome OS' }, 'linux'],
  ['unknown', { platform: '', userAgent: 'curl/8.0' }, 'other'],
  ['nothing at all', {}, 'other'],
];
for (const [name, input, want] of cases) test(`os-detect: ${name} -> ${want}`, () => assert.equal(detectOS(input), want));
