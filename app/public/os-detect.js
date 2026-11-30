// Which kind of computer is this browser on? Pure function over what the browser reports, so it can be tested with sample values.
// 'windows' | 'mac' | 'linux' | 'mobile' | 'other'. It only picks a default tab: the person can always choose another.
export function detectOS({ platform = '', userAgent = '', maxTouchPoints = 0, uaPlatform = '' } = {}) {
  const ua = String(userAgent);
  const p = `${uaPlatform} ${platform}`.toLowerCase();
  if (/android|iphone|ipad|ipod|mobile/i.test(ua)) return 'mobile';
  if (/mac/.test(p) && maxTouchPoints > 1) return 'mobile'; // an iPad that presents itself as a Mac
  if (/win/.test(p) || /windows/i.test(ua)) return 'windows';
  if (/mac/.test(p) || /macintosh|mac os/i.test(ua)) return 'mac';
  if (/linux|cros|x11/i.test(`${p} ${ua}`)) return 'linux';
  return 'other';
}

export const currentOS = () => detectOS({ platform: navigator.platform, userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints, uaPlatform: navigator.userAgentData?.platform || '' });
