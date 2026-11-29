// H5: whether window titles are collected for a person. The deployment-wide
// MON_COLLECT_WINDOW_TITLES switch can only turn titles off; below it the
// team override (true/false, null = inherit) beats the company setting,
// which defaults to on.
export function titlesEnabled({ globalOn = true, setting = null, team = null } = {}) {
  if (!globalOn) return false;
  if (team && typeof team.collectWindowTitles === 'boolean') return team.collectWindowTitles;
  if (setting && typeof setting.collectWindowTitles === 'boolean') return setting.collectWindowTitles;
  return true;
}
