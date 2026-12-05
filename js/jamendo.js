// Jamendo 音源：随机抽一首整曲（需要 Client ID）。
export const JAMENDO_API = 'https://api.jamendo.com/v3.0/tracks/';
export const LS_CID = 'guess-the-song.jamendo-client-id';

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function fetchJamendo(cid) {
  const params = new URLSearchParams({
    client_id: cid, format: 'json', limit: '50', audioformat: 'mp31', imagesize: '600',
    include: 'musicinfo', groupby: 'artist_id', order: 'popularity_total',
    type: 'single albumtrack', durationbetween: '90_600'
  });
  const data = await getJson(`${JAMENDO_API}?${params}`);
  if (data.headers && data.headers.status === 'failed') {
    throw new Error(data.headers.error_message || 'Jamendo 拒绝了请求');
  }
  const tracks = (data.results || []).filter((t) => t.audio && t.duration >= 90 && t.image);
  if (!tracks.length) throw new Error('没有可用整曲');
  const t = tracks[Math.floor(Math.random() * tracks.length)];
  const released = t.releasedate || t.release_date || '';
  return {
    provider: 'jamendo',
    title: t.name,
    artist: t.artist_name || '—',
    album: t.album_name || '',
    year: released ? new Date(released).getFullYear() : null,
    art: t.image,
    src: t.audio,
    total: t.duration,
    playable: t.duration
  };
}
