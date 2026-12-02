import assert from 'node:assert/strict';
import test from 'node:test';
import { unfurl, youtubeOf, xOf, isPrivateAddress, decodeEntities, parseMeta, createUnfurler } from '../lib/unfurl.mjs';

const json = (body, status = 200) => ({ ok: status < 400, status, headers: new Headers({ 'content-type': 'application/json' }), json: async () => body });
const html = (body, headers = {}) => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/html; charset=utf-8', ...headers }), arrayBuffer: async () => new TextEncoder().encode(body).buffer });
const publicDns = async () => [{ address: '93.184.216.34' }];

test('YouTube and X URLs are recognised', () => {
  assert.deepEqual(youtubeOf(new URL('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m5s')), { id: 'dQw4w9WgXcQ', start: 65, short: false });
  assert.equal(youtubeOf(new URL('https://youtu.be/dQw4w9WgXcQ')).id, 'dQw4w9WgXcQ');
  assert.equal(youtubeOf(new URL('https://youtube.com/shorts/aqz-KE-bpKQ')).short, true);
  assert.equal(youtubeOf(new URL('https://www.youtube.com/@channel')), null);
  assert.equal(youtubeOf(new URL('https://youtu.be/')), null);
  assert.equal(youtubeOf(new URL('https://youtube.com/shorts')), null);
  assert.deepEqual(xOf(new URL('https://x.com/jack/status/20?s=20')), { user: 'jack', id: '20' });
  assert.deepEqual(xOf(new URL('https://twitter.com/jack')), { user: 'jack' });
  assert.equal(xOf(new URL('https://x.com/home')), null);
  assert.equal(xOf(new URL('https://example.com/jack/status/20')), null);
});

test('private addresses are refused; fake-IP proxy space is not', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.20.0.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1', '0.0.0.0']) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['93.184.216.34', '198.18.0.4', '2606:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('a page card comes from OpenGraph meta, resolved against the page', async () => {
  const page = `<html><head><title>Fallback &amp; title</title>
    <meta property="og:title" content="Hello &quot;world&quot;"><meta name="description" content="A page.">
    <meta property="og:image" content="/img/card.png"><meta name="twitter:card" content="summary_large_image">
    <link rel="icon" href="/fav.svg"></head><body></body></html>`;
  const card = await unfurl('https://example.com/post', { fetchImpl: async () => html(page), lookup: publicDns });
  assert.equal(card.ok, true);
  assert.equal(card.kind, 'page');
  assert.equal(card.title, 'Hello "world"');
  assert.equal(card.description, 'A page.');
  assert.equal(card.image, 'https://example.com/img/card.png');
  assert.equal(card.large, true);
  assert.equal(card.icon, 'https://example.com/fav.svg');
  assert.equal(parseMeta('<title>Only &#x4e2d;</title>', 'https://a.b/').title, 'Only 中');
});

test('pages on private hosts are never fetched, redirects included', async () => {
  let calls = 0;
  const fetchImpl = async () => (calls++, html('<title>x</title>'));
  assert.equal((await unfurl('http://localhost/', { fetchImpl, lookup: publicDns })).ok, false);
  assert.equal((await unfurl('https://intranet.example/', { fetchImpl, lookup: async () => [{ address: '10.0.0.5' }] })).ok, false);
  assert.equal(calls, 0);
  const redirect = async () => ({ ok: false, status: 302, headers: new Headers({ location: 'http://169.254.169.254/latest' }), body: null });
  const r = await unfurl('https://example.com/go', { fetchImpl: redirect, lookup: async (host) => [{ address: host === '169.254.169.254' ? host : '93.184.216.34' }] });
  assert.equal(r.ok, false);
  assert.match(r.reason, /public/);
});

test('YouTube cards carry the id and oEmbed title; X posts carry text, author and media', async () => {
  const yt = await unfurl('https://youtu.be/dQw4w9WgXcQ', { fetchImpl: async (u) => (assert.match(u, /youtube\.com\/oembed/), json({ title: 'Never Gonna', author_name: 'Rick' })) });
  assert.deepEqual([yt.kind, yt.videoId, yt.title, yt.author], ['youtube', 'dQw4w9WgXcQ', 'Never Gonna', 'Rick']);
  assert.match(yt.image, /i\.ytimg\.com\/vi\/dQw4w9WgXcQ/);
  const tweet = {
    url: 'https://x.com/jack/status/20', text: 'just setting up my twttr', likes: 5, retweets: 2, replies: 1, created_timestamp: 1142974214,
    author: { name: 'jack', screen_name: 'jack', avatar_url: 'https://pbs.twimg.com/a_normal.jpg', verification: { verified: true } },
    media: { all: [{ type: 'photo', url: 'https://pbs.twimg.com/p.jpg', width: 10, height: 10 }, { type: 'video', thumbnail_url: 'https://t.jpg', variants: [{ content_type: 'video/mp4', bitrate: 256000, url: 'lo.mp4' }, { content_type: 'video/mp4', bitrate: 832000, url: 'mid.mp4' }] }] },
  };
  const x = await unfurl('https://twitter.com/jack/status/20', { fetchImpl: async (u) => (assert.match(u, /api\.fxtwitter\.com\/jack\/status\/20/), json({ tweet })) });
  assert.equal(x.kind, 'x');
  assert.equal(x.text, 'just setting up my twttr');
  assert.equal(x.author.avatar, 'https://pbs.twimg.com/a_200x200.jpg');
  assert.deepEqual(x.media.map((m) => [m.type, m.url]), [['photo', 'https://pbs.twimg.com/p.jpg'], ['video', 'mid.mp4']]);
  const gone = await unfurl('https://x.com/a/status/1', { fetchImpl: async () => json({ code: 404 }, 404) });
  assert.deepEqual([gone.ok, gone.kind], [false, 'x']);
});

test('the unfurler caches and merges requests', async () => {
  let calls = 0;
  const get = createUnfurler({ fetchImpl: async () => (calls++, json({ title: 'T' })) });
  const [a, b] = await Promise.all([get('https://youtu.be/dQw4w9WgXcQ'), get('https://youtu.be/dQw4w9WgXcQ')]);
  await get('https://youtu.be/dQw4w9WgXcQ');
  assert.equal(calls, 1);
  assert.equal(a, b);
});

test('URL parsers cover video starts, X routes, and address ranges', () => {
  for (const [url, start, short] of [
    ['https://youtube.com/watch?v=dQw4w9WgXcQ&start=90', 90, false],
    ['https://m.youtube.com/live/dQw4w9WgXcQ?t=1h2m3s', 3723, false],
    ['https://music.youtube.com/embed/dQw4w9WgXcQ?t=42', 42, false],
    ['https://youtube-nocookie.com/v/dQw4w9WgXcQ?t=invalid', undefined, false],
    ['https://youtu.be/not-a-video-id', undefined, undefined],
  ]) {
    const result = youtubeOf(new URL(url));
    if (start === undefined && short === undefined) assert.equal(result, null);
    else assert.deepEqual([result.start, result.short], [start, short]);
  }
  for (const [value, expected] of [['5s', 5], ['4m', 240], ['1h', 3600], ['1m2', undefined]]) {
    assert.equal(youtubeOf(new URL(`https://youtube.com/watch?v=dQw4w9WgXcQ&t=${value}`)).start, expected);
  }
  assert.equal(youtubeOf(new URL('https://youtube.com/watch')), null);
  assert.deepEqual(xOf(new URL('https://mobile.x.com/ana/statuses/123')), { user: 'ana', id: '123' });
  assert.deepEqual(xOf(new URL('https://x.com/i/web/status/123')), { user: 'i', id: '123' });
  assert.equal(xOf(new URL('https://x.com/i/web/status/12345678901234567890123456')), null);
  assert.equal(xOf(new URL('https://x.com/i/web/status')), null);
  assert.equal(xOf(new URL('https://x.com/user/status/nope')), null);
  assert.equal(xOf(new URL('https://x.com/notifications')), null);

  for (const ip of ['0.1.2.3', '224.0.0.1', '169.254.1.1', '172.31.0.1', '100.64.0.1', '100.127.255.255', 'fc00::1', 'fe80::1', 'ff02::1', '::ffff:10.0.0.1', 'not-an-ip']) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['172.15.0.1', '172.32.0.1', '192.0.2.1', '100.128.0.1', '::ffff:93.184.216.34']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('HTML metadata handles entities, precedence, invalid URLs, icon choices, and image dimensions', () => {
  assert.equal(decodeEntities('&AMP; &#65; &#X4e2d; &#x110000; &unknown;'), '& A 中 &#x110000; &unknown;');
  assert.equal(decodeEntities(null), '');
  assert.equal(decodeEntities(`&#${'9'.repeat(400)};`), `&#${'9'.repeat(400)};`);
  const meta = parseMeta(`<meta name="description" content="First"><meta property='og:description' content='Second'>
    <meta itemprop="og:title" content="A &amp; B"><meta property="og:image:secure_url" content="//cdn.example/image.png">
    <meta property="og:image:width" content="800"><meta property="og:image:height" content="500">
    <meta property="og:site_name" content="Site"><meta name="author" content="Writer"><meta property="article:published_time" content="today">
    <meta property="og:video" content="javascript:alert(1)"><meta name=bare content=plain>
    <link href="javascript:alert(1)">
    <link rel="shortcut icon" href="/favicon.ico"><link rel="apple-touch-icon" href="/touch.png">`, 'https://example.com/path');
  assert.equal(meta.title, 'A & B');
  assert.equal(meta.description, 'Second');
  assert.equal(meta.image, 'https://cdn.example/image.png');
  assert.equal(meta.large, true);
  assert.equal(meta.icon, 'https://example.com/touch.png');
  assert.equal(meta.video, '');
  assert.deepEqual([meta.site, meta.author, meta.published], ['Site', 'Writer', 'today']);
  assert.equal(parseMeta('<meta name=author content=bare>', 'https://example.com').author, 'bare');
  assert.equal(parseMeta('<meta name="twitter:image" content="/small.jpg"><meta name="twitter:card" content="summary">', 'https://example.com').large, false);
  assert.equal(parseMeta('<meta property="og:image" content="/wide.jpg"><meta property="og:image:width" content="500"><meta property="og:image:height" content="300">', 'https://example.com').large, true);
  assert.equal(parseMeta('<meta property="og:image" content="/narrow.jpg"><meta property="og:image:width" content="400"><meta property="og:image:height" content="400">', 'https://example.com').large, false);
  assert.equal(parseMeta('<title>Fallback title</title>', 'not a base').icon, '');
});

test('unfurl handles invalid input, provider fallbacks, profiles, and provider errors', async () => {
  assert.deepEqual(await unfurl('not a URL'), { ok: false, url: 'not a URL', reason: 'not a URL' });
  assert.deepEqual(await unfurl(null), { ok: false, url: '', reason: 'not a URL' });
  assert.equal((await unfurl('mailto:test@example.com')).reason, 'only http(s) links');
  const ytFallback = await unfurl('https://youtu.be/dQw4w9WgXcQ', { fetchImpl: async () => { throw new Error('offline'); } });
  assert.deepEqual([ytFallback.ok, ytFallback.title, ytFallback.author], [true, '', '']);
  const ytUrl = await unfurl('https://youtu.be/dQw4w9WgXcQ', { fetchImpl: async () => json({ title: 'T'.repeat(220), author_name: 'A', author_url: 12 }) });
  assert.equal(ytUrl.title.length, 200);
  assert.equal(ytUrl.authorUrl, undefined);
  assert.equal((await unfurl('https://youtu.be/dQw4w9WgXcQ', { fetchImpl: async () => json({ author_url: 'https://youtube.com/@a' }) })).authorUrl, 'https://youtube.com/@a');

  const profile = await unfurl('https://x.com/qa_team', { fetchImpl: async () => json({ user: { name: 'N'.repeat(90), screen_name: 'qa_team', avatar_url: 'avatar.jpg', verification: {}, description: 'D'.repeat(500), banner_url: 3, followers: '123', following: '', url: 4 } }) });
  assert.equal(profile.kind, 'x-profile');
  assert.equal(profile.author.name.length, 80);
  assert.equal(profile.author.avatar, 'avatar.jpg');
  assert.equal(profile.text.length, 400);
  assert.equal(profile.banner, '');
  assert.deepEqual([profile.followers, profile.following, profile.url], [123, undefined, 'https://x.com/qa_team']);
  const completeProfile = await unfurl('https://x.com/complete', { fetchImpl: async () => json({ user: { name: 'Complete', screen_name: 'complete', url: 'https://x.com/complete', banner_url: 'https://cdn.example/banner.png' } }) });
  assert.deepEqual([completeProfile.url, completeProfile.banner], ['https://x.com/complete', 'https://cdn.example/banner.png']);
  const quote = await unfurl('https://x.com/jack/status/21', { fetchImpl: async () => json({ tweet: { text: 'post', quote: { text: 'quote', url: 'https://example.com/quote', media: { photos: [{ type: 'photo', url: 'p' }], videos: [{ type: 'video', url: 'v' }] } } } }) });
  assert.equal(quote.quote.text, 'quote');
  assert.equal(quote.quote.media.length, 2);
  const mediaCases = await unfurl('https://x.com/jack/status/22', { fetchImpl: async () => json({ tweet: { text: 4, media: { all: [
    { type: 'gif', url: 'gif-original', variants: 'invalid' },
    { type: 'video', url: 'video-original', variants: [{ content_type: 'video/webm', bitrate: 900000 }] },
    { type: 'unknown', url: 'discarded' },
    { type: 'gif', url: 'sorted.gif', variants: [{ content_type: 'video/mp4' }, { content_type: 'video/mp4', bitrate: 10 }, { content_type: 'video/mp4' }] },
    { type: 'video', url: 'fallback-video.mp4', variants: [{ content_type: 'video/mp4', bitrate: 100 }] },
    { type: 'photo', url: 3 },
  ] } } }) });
  assert.equal(mediaCases.text, '');
  assert.deepEqual(mediaCases.media.map(({ type, url }) => [type, url]), [['gif', 'gif-original'], ['video', 'video-original'], ['gif', 'sorted.gif']]);
  const noMedia = await unfurl('https://x.com/jack/status/23', { fetchImpl: async () => json({ tweet: { media: { all: 'not-an-array' } } }) });
  assert.deepEqual(noMedia.media, []);
  const profileError = await unfurl('https://x.com/no_such_user', { fetchImpl: async () => json({ message: 'profile hidden' }) });
  assert.equal(profileError.reason, 'profile hidden');
  const missingProfile = await unfurl('https://x.com/missing_profile', { fetchImpl: async () => json({}) });
  assert.equal(missingProfile.reason, 'profile not found');
  const postError = await unfurl('https://x.com/a/status/1', { fetchImpl: async () => json({}) });
  assert.equal(postError.reason, 'post not found');
  const oddThrown = await unfurl('https://x.com/a/status/2', { fetchImpl: async () => { throw null; } });
  assert.equal(oddThrown.reason, 'null');
  const timeout = await unfurl('https://example.com/slow', { fetchImpl: async () => { throw new DOMException('Too slow', 'TimeoutError'); }, lookup: publicDns });
  assert.equal(timeout.reason, 'timed out');
  const noMessage = await unfurl('https://example.com/no-message', { fetchImpl: async () => { throw null; }, lookup: publicDns });
  assert.equal(noMessage.reason, 'null');
});

test('public page fetching enforces host, port, DNS, and redirect limits', async () => {
  const noFetch = async () => { throw new Error('must not fetch'); };
  for (const raw of ['http://x/', 'https://a.local/', 'https://a.internal/', 'https://a.localhost/', 'https://example.com:9000/', 'https://[::1]/']) {
    const card = await unfurl(raw, { fetchImpl: noFetch, lookup: async () => [{ address: '93.184.216.34' }] });
    assert.equal(card.ok, false, raw);
  }
  assert.equal((await unfurl('https://empty.example/', { fetchImpl: noFetch, lookup: async () => [] })).reason, 'not a public address');
  assert.equal((await unfurl('https://mixed.example/', { fetchImpl: noFetch, lookup: async () => [{ address: '93.184.216.34' }, { address: '192.168.1.1' }] })).reason, 'not a public address');
  const accepted = await unfurl('http://example.com:8080/', { fetchImpl: async () => html('<title>ok</title>'), lookup: publicDns });
  assert.equal(accepted.ok, true);

  let hops = 0;
  const tooMany = await unfurl('https://example.com/0', { lookup: publicDns, fetchImpl: async (url) => { hops += 1; return { ok: false, status: 302, headers: new Headers({ location: `${new URL(url).pathname.slice(1)}/` }), body: { cancel: async () => { throw new Error('already drained'); } } }; } });
  assert.equal(tooMany.reason, 'too many redirects');
  assert.equal(hops, 5);
  const badDns = await unfurl('https://dns.example/', { lookup: async () => { throw new Error('DNS failed'); }, fetchImpl: noFetch });
  assert.equal(badDns.reason, 'DNS failed');
  const nonHttpRedirect = await unfurl('https://example.com/redirect-scheme', { lookup: publicDns, fetchImpl: async () => ({ ok: false, status: 302, headers: new Headers({ location: 'ftp://example.com/file' }), body: null }) });
  assert.equal(nonHttpRedirect.reason, 'only http(s) links');
});

test('page cards support image, status, charset sniffing, streaming caps, and error paths', async () => {
  const imageResponse = { ok: true, status: 200, headers: new Headers({ 'content-type': 'image/png' }), body: { cancel: () => { throw new Error('closed'); } } };
  const imageCard = await unfurl('https://example.com/images/a%20b.png', { fetchImpl: async () => imageResponse, lookup: publicDns });
  assert.deepEqual([imageCard.kind, imageCard.title, imageCard.image], ['image', 'a b.png', 'https://example.com/images/a%20b.png']);
  const imageWithoutName = await unfurl('https://example.com/images/', { fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'image/jpeg' }) }), lookup: publicDns });
  assert.equal(imageWithoutName.title, 'example.com');
  const malformedImageName = await unfurl('https://example.com/%E0%A4%A', { fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'image/jpeg' }) }), lookup: publicDns });
  assert.match(malformedImageName.reason, /URI malformed/);
  assert.equal((await unfurl('https://example.com/missing', { fetchImpl: async () => ({ ok: false, status: 503, headers: new Headers() }), lookup: publicDns })).reason, 'HTTP 503');
  assert.match((await unfurl('https://example.com/pdf', { fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'application/pdf' }), arrayBuffer: async () => new ArrayBuffer(0) }), lookup: publicDns })).reason, /not a page/);
  assert.equal((await unfurl('https://example.com/empty', { fetchImpl: async () => html('<html></html>'), lookup: publicDns })).reason, 'no preview data');

  const latin1 = Buffer.from('<meta charset="iso-8859-1"><title>Caf\xe9</title>', 'latin1');
  const sniffed = await unfurl('https://example.com/sniff', { fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => latin1.buffer.slice(latin1.byteOffset, latin1.byteOffset + latin1.byteLength) }), lookup: publicDns });
  assert.equal(sniffed.title, 'Café');
  const badCharset = await unfurl('https://example.com/bad-charset', { fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/html; charset=madeup' }), arrayBuffer: async () => new TextEncoder().encode('<title>fallback</title>').buffer }), lookup: publicDns });
  assert.equal(badCharset.title, 'fallback');

  const streamHtml = new TextEncoder().encode('<title>streamed</title>');
  let streamRead = 0;
  const streamed = await unfurl('https://example.com/stream', { fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/html' }), body: { getReader: () => ({ read: async () => streamRead++ ? { done: true } : { done: false, value: streamHtml }, cancel: async () => {} }) } }), lookup: publicDns });
  assert.equal(streamed.title, 'streamed');
  const largeChunk = new Uint8Array(768 * 1024).fill(32);
  let cancelled = false;
  const capped = await unfurl('https://example.com/capped', { fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/html' }), body: { getReader: () => ({ read: async () => ({ done: false, value: largeChunk }), cancel: async () => { cancelled = true; throw new Error('already closed'); } }) } }), lookup: publicDns });
  assert.equal(cancelled, true);
  assert.equal(capped.reason, 'no preview data');

  const finalPage = await unfurl('https://example.com/redirect', { fetchImpl: async (url) => new URL(url).pathname === '/redirect' ? ({ ok: false, status: 301, headers: new Headers({ location: '/final' }), body: null }) : html('<meta property="og:title" content="Final"><meta property="og:site_name" content="The site">'), lookup: publicDns });
  assert.deepEqual([finalPage.finalUrl, finalPage.site], ['https://example.com/final', 'The site']);
  const noType = await unfurl('https://example.com/no-type', { fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => new TextEncoder().encode('<meta name="description" content="only description">').buffer }), lookup: publicDns });
  assert.equal(noType.description, 'only description');
});

test('failed preview cache expires and evicts oldest entries at its size limit', async () => {
  let now = 0;
  const get = createUnfurler({ now: () => now });
  assert.equal((await get(null)).url, '');
  const first = await get('invalid URL');
  assert.strictEqual(await get('invalid URL'), first);
  now = 600_001;
  assert.notStrictEqual(await get('invalid URL'), first);

  const bounded = createUnfurler();
  const initial = await bounded('invalid-0');
  for (let i = 1; i <= 500; i += 1) await bounded(`invalid-${i}`);
  assert.notStrictEqual(await bounded('invalid-0'), initial);
});
