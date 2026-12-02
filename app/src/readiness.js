// Is an employee ready to render on their own computer? One verdict per person for the administrator's Team screen and the rollout
// check: what is missing, in plain words, and how urgent it is. Pure function of the account and the computers it owns.
//   level: 'ok' (ready) | 'info' (a step the employee has not done yet) | 'warn' (needs a look) | 'bad' (broken) | 'gray' (disabled)

/** Compares "1.10.0" with "1.9.2": true when a is older than b. */
const older = (a, b) => {
  const x = String(a).split('.').map(Number); const y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0); }
  return false;
};

/**
 * @param user       { disabled, lastLoginAt, mustChangePassword }
 * @param computers  [{ name, online, lastSeen, info: { agentVersion, update, selfTest, os } }]
 * @param bundle     the website's helper bundle ({ version }) or null
 * @returns { level, text }
 */
export function readiness(user, computers = [], bundle = null) {
  if (user.disabled) return { level: 'gray', text: 'Disabled' };
  if (!user.lastLoginAt) return { level: 'info', text: 'Invited: has not logged in yet' };
  if (user.mustChangePassword) return { level: 'info', text: 'Logged in but has not chosen their own password yet' };
  if (!computers.length) return { level: 'info', text: 'No computer connected yet' };
  const online = computers.filter((c) => c.online);
  if (!online.length) {
    const seen = computers.map((c) => c.lastSeen).filter(Boolean).sort().at(-1);
    return { level: 'warn', text: `Computer offline${seen ? ` (last seen ${seen.slice(0, 16).replace('T', ' ')} UTC)` : ''}: their videos wait until it is on` };
  }
  for (const c of online) {
    const i = c.info || {};
    if (String(i.selfTest || '').startsWith('failed')) return { level: 'bad', text: `${c.name} cannot render: ${String(i.selfTest).replace(/^failed:\s*/, '')}` };
    if (String(i.update || '').startsWith('failed')) return { level: 'warn', text: `${c.name} could not update its helper: ${String(i.update).replace(/^failed:\s*/, '')}` };
    if (String(i.update || '').startsWith('blocked')) return { level: 'warn', text: `${c.name} needs the helper reinstalled: ${String(i.update).replace(/^blocked:\s*/, '')}` };
  }
  if (bundle?.version && online.every((c) => c.info?.agentVersion && older(c.info.agentVersion, bundle.version)) && online.every((c) => c.info?.update === 'manual')) {
    return { level: 'warn', text: 'Helper is out of date and cannot update itself (it was not started by the installer)' };
  }
  const updating = online.find((c) => ['downloading', 'ready'].includes(String(c.info?.update)));
  return { level: 'ok', text: updating ? `Ready (${updating.name} is installing a helper update)` : 'Ready' };
}
