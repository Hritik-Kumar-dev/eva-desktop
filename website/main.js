// Point the download buttons at the newest published release. Without it (offline,
// rate limited, no release) every button still opens the releases page.
const RELEASES = 'https://api.github.com/repos/Hritik-Kumar-dev/eva-desktop/releases?per_page=5';

const agent = navigator.userAgent;
const os = /Windows/.test(agent) ? 'windows'
  : /Macintosh/.test(agent) ? 'mac'
  : /Linux/.test(agent) && !/Android/.test(agent) ? 'linux'
  : undefined;
const card = os && document.querySelector(`[data-os="${os}"]`);
card?.classList.add('current');

async function load() {
  const response = await fetch(RELEASES);
  if (!response.ok) return;
  const release = (await response.json()).find((item) => !item.draft && item.assets.length);
  if (!release) return;

  for (const link of document.querySelectorAll('[data-asset]')) {
    const asset = release.assets.find((item) => new RegExp(link.dataset.asset).test(item.name));
    if (!asset) continue;
    link.href = asset.browser_download_url;
    link.title = `${asset.name} · ${(asset.size / 1048576).toFixed(0)} MB`;
  }
  const label = `${release.tag_name}${release.prerelease ? ' (early release)' : ''}`;
  document.getElementById('version').textContent = `Latest version: ${label}`;
  document.getElementById('release-note').textContent = `${label}. Free and open source (MIT). Linux, macOS and Windows.`;

  // Browsers do not reliably reveal the Mac's chip, so Mac users choose below.
  if (os === 'linux' || os === 'windows') {
    const best = card.querySelector('[data-asset]');
    const primary = document.getElementById('primary');
    primary.href = best.href;
    primary.textContent = `Download for ${os === 'linux' ? 'Linux (.deb)' : 'Windows'}`;
  }
}

load().catch(() => undefined);
