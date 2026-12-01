import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

// Starter catalogue of common Windows apps. processName is the executable as
// reported by the agent (stored upper-case). Admins refine these in the UI.
const APPS = [
  // Communication
  { processName: 'OUTLOOK.EXE', displayName: 'Outlook', category: 'COMMUNICATION', weight: 'NEUTRAL' },
  { processName: 'OLK.EXE', displayName: 'Outlook (new)', category: 'COMMUNICATION', weight: 'NEUTRAL' },
  // Meeting/call apps are PRODUCTIVE (not the COMMUNICATION default of NEUTRAL):
  // someone on a call is often hands-off the keyboard/mouse for long stretches,
  // so when there IS any detected activity in one of these, it should count as
  // real work rather than being lumped in with e.g. checking Outlook.
  { processName: 'TEAMS.EXE', displayName: 'Microsoft Teams', category: 'COMMUNICATION', weight: 'PRODUCTIVE' },
  { processName: 'MS-TEAMS.EXE', displayName: 'Microsoft Teams (new)', category: 'COMMUNICATION', weight: 'PRODUCTIVE' },
  { processName: 'ZOOM.EXE', displayName: 'Zoom', category: 'COMMUNICATION', weight: 'PRODUCTIVE' },
  { processName: 'SLACK.EXE', displayName: 'Slack', category: 'COMMUNICATION', weight: 'NEUTRAL' },

  // Productive / Office
  { processName: 'EXCEL.EXE', displayName: 'Excel', category: 'PRODUCTIVE', weight: 'PRODUCTIVE' },
  { processName: 'WINWORD.EXE', displayName: 'Word', category: 'PRODUCTIVE', weight: 'PRODUCTIVE' },
  { processName: 'POWERPNT.EXE', displayName: 'PowerPoint', category: 'PRODUCTIVE', weight: 'PRODUCTIVE' },
  { processName: 'ONENOTE.EXE', displayName: 'OneNote', category: 'PRODUCTIVE', weight: 'PRODUCTIVE' },
  { processName: 'WINPROJ.EXE', displayName: 'Project', category: 'PRODUCTIVE', weight: 'PRODUCTIVE' },
  { processName: 'MSACCESS.EXE', displayName: 'Access', category: 'PRODUCTIVE', weight: 'PRODUCTIVE' },
  { processName: 'ACROBAT.EXE', displayName: 'Adobe Acrobat', category: 'PRODUCTIVE', weight: 'PRODUCTIVE' },
  { processName: 'ACRORD32.EXE', displayName: 'Adobe Acrobat Reader', category: 'PRODUCTIVE', weight: 'PRODUCTIVE' },

  // Development
  { processName: 'CODE.EXE', displayName: 'VS Code', category: 'DEVELOPMENT', weight: 'PRODUCTIVE' },
  { processName: 'DEVENV.EXE', displayName: 'Visual Studio', category: 'DEVELOPMENT', weight: 'PRODUCTIVE' },
  { processName: 'WINDOWSTERMINAL.EXE', displayName: 'Windows Terminal', category: 'DEVELOPMENT', weight: 'PRODUCTIVE' },
  { processName: 'POWERSHELL.EXE', displayName: 'PowerShell', category: 'DEVELOPMENT', weight: 'PRODUCTIVE' },
  { processName: 'PWSH.EXE', displayName: 'PowerShell 7', category: 'DEVELOPMENT', weight: 'PRODUCTIVE' },
  { processName: 'CMD.EXE', displayName: 'Command Prompt', category: 'DEVELOPMENT', weight: 'PRODUCTIVE' },
  { processName: 'SSMS.EXE', displayName: 'SQL Server Management Studio', category: 'DEVELOPMENT', weight: 'PRODUCTIVE' },

  // Windows itself (real names instead of EXPLORER.EXE etc.; neutral, companies can override)
  { processName: 'EXPLORER.EXE', displayName: 'File Explorer', category: 'ADMIN_BACKOFFICE', weight: 'NEUTRAL' },
  { processName: 'TASKMGR.EXE', displayName: 'Task Manager', category: 'ADMIN_BACKOFFICE', weight: 'NEUTRAL' },
  { processName: 'SEARCHHOST.EXE', displayName: 'Windows Search', category: 'ADMIN_BACKOFFICE', weight: 'NEUTRAL' },
  { processName: 'SEARCHAPP.EXE', displayName: 'Windows Search', category: 'ADMIN_BACKOFFICE', weight: 'NEUTRAL' },
  { processName: 'STARTMENUEXPERIENCEHOST.EXE', displayName: 'Start menu', category: 'ADMIN_BACKOFFICE', weight: 'NEUTRAL' },
  { processName: 'SHELLEXPERIENCEHOST.EXE', displayName: 'Windows notifications and taskbar', category: 'ADMIN_BACKOFFICE', weight: 'NEUTRAL' },
  { processName: 'OPENWITH.EXE', displayName: 'Open with (Windows)', category: 'ADMIN_BACKOFFICE', weight: 'NEUTRAL' },
  { processName: 'SYSTEMSETTINGS.EXE', displayName: 'Windows Settings', category: 'ADMIN_BACKOFFICE', weight: 'NEUTRAL' },
  { processName: 'SNIPPINGTOOL.EXE', displayName: 'Snipping Tool', category: 'ADMIN_BACKOFFICE', weight: 'NEUTRAL' },
  { processName: 'NOTEPAD.EXE', displayName: 'Notepad', category: 'PRODUCTIVE', weight: 'NEUTRAL' },
  { processName: 'CALCULATORAPP.EXE', displayName: 'Calculator', category: 'PRODUCTIVE', weight: 'NEUTRAL' },
  { processName: 'ONEDRIVE.EXE', displayName: 'OneDrive', category: 'ADMIN_BACKOFFICE', weight: 'NEUTRAL' },

  // Admin / back-office
  { processName: 'MMC.EXE', displayName: 'Microsoft Management Console', category: 'ADMIN_BACKOFFICE', weight: 'PRODUCTIVE' },

  // RMM / Support (remote management + remote-access tooling)
  { processName: 'MSTSC.EXE', displayName: 'Remote Desktop', category: 'RMM_SUPPORT', weight: 'PRODUCTIVE' },
  { processName: 'NINJARMMAGENT.EXE', displayName: 'NinjaOne Agent', category: 'RMM_SUPPORT', weight: 'PRODUCTIVE' },
  { processName: 'TEAMVIEWER.EXE', displayName: 'TeamViewer', category: 'RMM_SUPPORT', weight: 'PRODUCTIVE' },
  { processName: 'ANYDESK.EXE', displayName: 'AnyDesk', category: 'RMM_SUPPORT', weight: 'PRODUCTIVE' },

  // Research / browsers (neutral by default — context varies)
  { processName: 'CHROME.EXE', displayName: 'Google Chrome', category: 'RESEARCH', weight: 'NEUTRAL' },
  { processName: 'MSEDGE.EXE', displayName: 'Microsoft Edge', category: 'RESEARCH', weight: 'NEUTRAL' },
  { processName: 'FIREFOX.EXE', displayName: 'Firefox', category: 'RESEARCH', weight: 'NEUTRAL' },

  // Social
  { processName: 'WHATSAPP.EXE', displayName: 'WhatsApp', category: 'SOCIAL', weight: 'NON_PRODUCTIVE' },

  // Social / leisure (desktop apps — browser-based sites are matched by title later)
  { processName: 'DISCORD.EXE', displayName: 'Discord', category: 'SOCIAL', weight: 'NON_PRODUCTIVE' },
  { processName: 'TIKTOK.EXE', displayName: 'TikTok', category: 'SOCIAL', weight: 'NON_PRODUCTIVE' },
  { processName: 'TELEGRAM.EXE', displayName: 'Telegram', category: 'SOCIAL', weight: 'NON_PRODUCTIVE' },

  // Entertainment
  { processName: 'SPOTIFY.EXE', displayName: 'Spotify', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { processName: 'VLC.EXE', displayName: 'VLC Media Player', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { processName: 'STEAM.EXE', displayName: 'Steam', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { processName: 'NETFLIX.EXE', displayName: 'Netflix', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { processName: 'EPICGAMESLAUNCHER.EXE', displayName: 'Epic Games', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
];

// Title/page keyword rules for browser-based sites (matched in the window title).
// These apply no matter how a company has classified the browser itself —
// see the BROWSER_PROCESSES carve-out in lib/monitoring-rollup.js.
const TITLE_RULES = [
  // Video / streaming
  { keyword: 'youtube', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'netflix', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'twitch', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'disney+', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'prime video', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'iplayer', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'hulu', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'max.com', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'paramount+', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'now tv', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'britbox', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'dailymotion', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  // Music
  { keyword: 'spotify', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'soundcloud', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'apple music', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'amazon music', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'deezer', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'tidal', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'pandora', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  // Social media
  { keyword: 'facebook', category: 'SOCIAL', weight: 'NON_PRODUCTIVE' },
  { keyword: 'instagram', category: 'SOCIAL', weight: 'NON_PRODUCTIVE' },
  { keyword: 'tiktok', category: 'SOCIAL', weight: 'NON_PRODUCTIVE' },
  { keyword: 'reddit', category: 'SOCIAL', weight: 'NON_PRODUCTIVE' },
  { keyword: 'twitter', category: 'SOCIAL', weight: 'NON_PRODUCTIVE' },
  { keyword: 'snapchat', category: 'SOCIAL', weight: 'NON_PRODUCTIVE' },
  { keyword: 'pinterest', category: 'SOCIAL', weight: 'NON_PRODUCTIVE' },
  { keyword: 'messenger', category: 'SOCIAL', weight: 'NON_PRODUCTIVE' },
  { keyword: 'whatsapp', category: 'SOCIAL', weight: 'NON_PRODUCTIVE' },
  { keyword: 'threads', category: 'SOCIAL', weight: 'NON_PRODUCTIVE' },
  { keyword: 'tumblr', category: 'SOCIAL', weight: 'NON_PRODUCTIVE' },
  // Games (browser-based / cloud)
  { keyword: 'roblox', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'poki.com', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'miniclip', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'crazygames', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'coolmathgames', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'friv.com', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'kongregate', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'armorgames', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'itch.io', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'y8.com', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'gamejolt', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'chess.com', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'minecraft', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
  { keyword: 'fortnite', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' },
];

async function main() {
  let created = 0, updated = 0;
  for (const app of APPS) {
    const res = await prisma.monitoredApp.upsert({
      where: { processName: app.processName },
      update: { displayName: app.displayName, category: app.category, weight: app.weight },
      create: app,
    });
    if (res.createdAt.getTime() === res.updatedAt.getTime()) created++; else updated++;
  }
  console.log(`Monitored app catalogue seeded: ${created} created, ${updated} updated (${APPS.length} total).`);

  let rulesCreated = 0;
  for (const rule of TITLE_RULES) {
    const res = await prisma.titleRule.upsert({
      where: { keyword: rule.keyword },
      update: {}, // don't clobber admin edits
      create: rule,
    });
    if (res.createdAt.getTime() === res.updatedAt.getTime()) rulesCreated++;
  }
  console.log(`Title rules seeded: ${rulesCreated} created (${TITLE_RULES.length} total).`);
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
