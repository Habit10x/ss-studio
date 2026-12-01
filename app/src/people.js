// Who may see and use what. Every job, CSV batch, uploaded source video and connected computer belongs to the person who made it
// (the name typed in the browser). Other people never see it and cannot use it. Anything with NO owner (made through the API, or
// before names existed) is shared. This is a trusted-team arrangement, not a security wall: there is one shared Studio password,
// so someone who knows it could type another person's name. See docs/AGENT.md.

/** Names are compared without regard to case or surrounding spaces ("Anna" = " anna "). */
export const ownerKey = (s) => String(s ?? '').trim().toLowerCase();
export const sameOwner = (a, b) => ownerKey(a) === ownerKey(b);

/** A person's name from a request header: decoded, control characters and angle brackets removed, one line, 40 characters. */
export function cleanPerson(raw) {
  let s = String(raw ?? '');
  try { s = decodeURIComponent(s); } catch { /* keep as is */ }
  return s.replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
}

/** May `person` see an item owned by `itemOwner`? Their own, or one nobody owns. */
export const canSee = (itemOwner, person) => !itemOwner || sameOwner(itemOwner, person);
