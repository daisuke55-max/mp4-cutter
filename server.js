'use strict';
// 動画カット・圧縮ツール(このPC専用)
// ブラウザの画面で動画を見ながら、必要な時間の範囲だけを切り出し、解像度と画質を下げて小さく保存する。
// 動画の処理は ffmpeg に任せる。外には一切つながない(127.0.0.1 だけで待ち受ける)。

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const os = require('os');

const TOKEN = crypto.randomBytes(16).toString('hex');
const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.avi', '.m4v', '.webm', '.ts', '.mts', '.m2ts', '.rm', '.rmvb', '.wmv', '.flv']);
const MIME = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.webm': 'video/webm' };
// ブラウザを閉じたまま放っておいたら、サーバーも自分で終わる(メモリを使い続けないように)
const IDLE_EXIT_MS = 5 * 60 * 1000;

// ffmpeg / ffprobe の場所を探す(PATH → winget の入れ場所)
function findBin(name) {
  const exe = name + '.exe';
  for (const d of (process.env.PATH || '').split(path.delimiter)) {
    try {
      const p = path.join(d.replace(/"/g, ''), exe);
      if (fs.existsSync(p)) return p;
    } catch { /* 次へ */ }
  }
  const pk = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
  try {
    for (const dir of fs.readdirSync(pk)) {
      if (!/ffmpeg/i.test(dir)) continue;
      for (const sub of fs.readdirSync(path.join(pk, dir))) {
        const p = path.join(pk, dir, sub, 'bin', exe);
        if (fs.existsSync(p)) return p;
      }
    }
  } catch { /* 見つからない */ }
  return null;
}
const FFMPEG = findBin('ffmpeg');
const FFPROBE = findBin('ffprobe');

function runCapture(cmd, args, env) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, env: env ? { ...process.env, ...env } : process.env });
    let out = '';
    let err = '';
    p.stdout.setEncoding('utf8');
    p.stderr.setEncoding('utf8');
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

// Windows の「ファイルを選ぶ」「フォルダを選ぶ」画面を出す(PowerShell を使う)
// env: 画面に渡す値(ファイル名など)。命令文に直接入れず、環境変数で渡す(安全のため)
function psDialog(script, env) {
  const full =
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;' +
    'Add-Type -AssemblyName System.Windows.Forms;' +
    '$f=New-Object System.Windows.Forms.Form;$f.TopMost=$true;' +
    script;
  const enc = Buffer.from(full, 'utf16le').toString('base64');
  return runCapture('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', enc], env).then((r) =>
    r.out.replace(/^﻿/, '').trim(),
  );
}
const PICK_FILES =
  "$d=New-Object System.Windows.Forms.OpenFileDialog;$d.Title='使う動画を、選んでください(まとめて選ぶときは、Ctrl を押しながらクリック)';$d.Multiselect=$true;" +
  "$d.Filter='動画ファイル|*.mp4;*.mov;*.mkv;*.avi;*.m4v;*.webm;*.ts;*.mts;*.m2ts;*.rm;*.rmvb;*.wmv;*.flv|すべてのファイル|*.*';" +
  'if($d.ShowDialog($f) -eq \'OK\'){$d.FileNames -join "`n"}';
// 編集内容のファイル(.mp4cut)を保存する・開く画面
const SAVE_PROJECT =
  "$d=New-Object System.Windows.Forms.SaveFileDialog;$d.Title='編集内容を保存';" +
  "$d.Filter='動画カットの編集ファイル (*.mp4cut)|*.mp4cut';$d.DefaultExt='mp4cut';$d.AddExtension=$true;$d.OverwritePrompt=$true;" +
  "$d.FileName=$env:MP4CUT_NAME;if($env:MP4CUT_DIR -and (Test-Path -LiteralPath $env:MP4CUT_DIR)){$d.InitialDirectory=$env:MP4CUT_DIR};" +
  "if($d.ShowDialog($f) -eq 'OK'){$d.FileName}";
const OPEN_PROJECT =
  "$d=New-Object System.Windows.Forms.OpenFileDialog;$d.Title='保存した編集内容を開く';" +
  "$d.Filter='動画カットの編集ファイル (*.mp4cut)|*.mp4cut|すべてのファイル|*.*';" +
  "if($env:MP4CUT_DIR -and (Test-Path -LiteralPath $env:MP4CUT_DIR)){$d.InitialDirectory=$env:MP4CUT_DIR};" +
  "if($d.ShowDialog($f) -eq 'OK'){$d.FileName}";
// 元の動画を、ごみ箱に入れる(完全には消さない)。ごみ箱のない場所(ネットワーク、USBメモリなど)のものは、入れずに残す
const TRASH_FILES =
  "Add-Type -AssemblyName Microsoft.VisualBasic;" +
  "foreach($p in ($env:MP4CUT_FILES | ConvertFrom-Json)){" +
  "try{if($p.StartsWith('\\\\')){'SKIP' + [char]9 + $p;continue};" +
  "$d=New-Object System.IO.DriveInfo([System.IO.Path]::GetPathRoot($p));" +
  "if($d.DriveType -ne 'Fixed'){'SKIP' + [char]9 + $p;continue};" +
  "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p,'OnlyErrorDialogs','SendToRecycleBin');" +
  "'OK' + [char]9 + $p}catch{'ERR' + [char]9 + $p + [char]9 + $_.Exception.Message}}";
const PICK_FOLDER =
  "$d=New-Object System.Windows.Forms.FolderBrowserDialog;$d.Description='保存するフォルダを選んでください';" +
  "if($d.ShowDialog($f) -eq 'OK'){$d.SelectedPath}";

function parseFps(t) {
  const m = /^(\d+)\/(\d+)$/.exec(String(t || ''));
  const f = m && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : NaN;
  return f > 0 && f <= 120 ? f : 0;
}

// 選んだ動画の情報(長さ・大きさ・解像度など)
async function probe(file) {
  if (!FFPROBE) throw new Error('ffprobe が見つかりません');
  const r = await runCapture(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  if (r.code !== 0) throw new Error('この動画を読み込めませんでした');
  const j = JSON.parse(r.out);
  const streams = j.streams || [];
  const v = streams.find((s) => s.codec_type === 'video');
  if (!v) throw new Error('映像が見つかりませんでした');
  const a = streams.find((s) => s.codec_type === 'audio');
  // スマホの動画などは、「横向きに撮ったものを、縦に見せる」印がついていることがある。見える向きの大きさにそろえる
  const rotTag = Number((v.tags && v.tags.rotate) || ((v.side_data_list || []).find((d) => d.rotation !== undefined) || {}).rotation || 0);
  const sideways = Math.abs(rotTag) % 180 === 90;
  const duration = parseFloat((j.format && j.format.duration) || v.duration);
  if (!(duration > 0)) throw new Error('動画の長さが分かりませんでした');
  return {
    file,
    name: path.basename(file),
    duration,
    size: Number((j.format && j.format.size) || fs.statSync(file).size),
    width: sideways ? v.height : v.width,
    height: sideways ? v.width : v.height,
    vcodec: v.codec_name,
    hasAudio: !!a,
    fps: parseFps(v.avg_frame_rate) || parseFps(v.r_frame_rate) || 30,
  };
}

// 解像度・画質などの選択を覚えておく(次に起動したときも、同じ設定で始まる)。
// 保存先は、ツールのフォルダの外(AppData)。ツールを入れ直しても消えない。
const HEIGHTS = [0, 360, 480, 540, 720, 1080];
// 動画の向き: 90 = 右に90度(時計回り)、270 = 左に90度、180 = 上下さかさま
const ROTATIONS = [0, 90, 180, 270];
const ROTATE_FILTER = { 0: null, 90: 'transpose=1', 270: 'transpose=2', 180: 'hflip,vflip' };
// 処理の速さ: 速いほど早く終わるが、同じ画質でも、ファイルが少し大きくなる
// 枠への入れ方: fit = 枠に収める(余った所は黒)、110〜200 = その割合(%)に大きくして、はみ出た所は切る、fill = 枠いっぱいに広げて、はみ出た所は切る
const FITS = ['fit', '110', '120', '130', '140', '150', '160', '170', '180', '190', '200', 'fill'];
const PRESETS = { fast: 'veryfast', normal: 'medium', slow: 'slow' };
const DEFAULT_SETTINGS = { height: 720, crf: 26, audio: true, merge: true, speed: 'fast', label: false };
const SETTINGS_FILE = path.join(process.env.APPDATA || __dirname, 'mp4-cutter', 'settings.json');
function cleanSettings(s) {
  const o = { ...DEFAULT_SETTINGS };
  if (s && HEIGHTS.includes(s.height)) o.height = s.height;
  if (s && Number.isInteger(s.crf) && s.crf >= 16 && s.crf <= 40) o.crf = s.crf;
  if (s && typeof s.audio === 'boolean') o.audio = s.audio;
  if (s && typeof s.merge === 'boolean') o.merge = s.merge;
  if (s && typeof s.label === 'boolean') o.label = s.label;
  if (s && Object.hasOwn(PRESETS, s.speed)) o.speed = s.speed;
  return o;
}
function loadSettings() {
  try {
    return cleanSettings(JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
function saveSettings(s) {
  try {
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2));
  } catch { /* 保存できなくても、ツールは使える */ }
}

// 読み込んだ動画(場所 → 情報)と、書き出しの状況
const state = { probed: new Map() };
// sources: 書き出しがうまくいったときの、元の動画の場所(ごみ箱に入れてよいのは、この中だけ)
const job = { running: false, cancel: false, merging: false, total: 0, index: 0, percent: 0, results: [], error: null, child: null, sources: [] };
// プレビューのために開いている動画(ごみ箱に入れる前に、閉じる)
const openStreams = new Set();
let lastPing = Date.now();

function uniquePath(p) {
  if (!fs.existsSync(p)) return p;
  const { dir, name, ext } = path.parse(p);
  for (let i = 2; ; i++) {
    const q = path.join(dir, `${name}(${i})${ext}`);
    if (!fs.existsSync(q)) return q;
  }
}
const stamp = (sec) => {
  const s = Math.max(0, Math.floor(sec));
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}h${p(Math.floor((s % 3600) / 60))}m${p(s % 60)}s`;
};

function presetOf(opt) {
  return PRESETS[opt.speed] || PRESETS[DEFAULT_SETTINGS.speed];
}

// ffmpeg を動かして、進み具合(job.percent)を更新する。dur は、書き出す長さ(秒)
function runFfmpeg(args, dur, failMsg) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, args, { windowsHide: true });
    job.child = child;
    let buf = '';
    let tail = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(line); // どちらも単位はマイクロ秒
        if (m) job.percent = Math.min(100, (Number(m[1]) / 1e6 / dur) * 100);
      }
    });
    child.stderr.on('data', (d) => (tail = (tail + d).slice(-600)));
    child.on('error', reject);
    child.on('close', (code) => {
      job.child = null;
      if (job.cancel) return reject(new Error('中止しました'));
      if (code !== 0) return reject(new Error(failMsg + ': ' + tail.trim().split('\n').pop()));
      resolve();
    });
  });
}

// 1つの素材(動画の一部、または動画まるごと)を、解像度と画質を下げて書き出す。
// ctx: 枠の大きさ({ W, H })。向きや大きさの違う素材をつなげるときは、unify: true と fps もつく。枠に入れる必要がなければ null
function scaleToFrame(ctx, fit) {
  const { W, H } = ctx;
  let f;
  if (fit === 'fill') f = `scale=${W}:${H}:force_original_aspect_ratio=increase:force_divisible_by=2,crop=${W}:${H}`;
  else if (fit !== 'fit') {
    const k = Number(fit) / 100;
    f = `scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,scale=trunc(iw*${k}/2)*2:trunc(ih*${k}/2)*2,crop=min(iw\\,${W}):min(ih\\,${H}),pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2`;
  } else f = `scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2`;
  return f + ',setsar=1' + (ctx.fps ? `,fps=${ctx.fps}` : '');
}
// 動画の左上に、元の動画のファイル名を入れる(日本語の名前も出るよう、Windows の日本語の字体を使う)
const LABEL_FONT = ['meiryo.ttc', 'YuGothM.ttc', 'msgothic.ttc']
  .map((n) => path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts', n))
  .find((p) => fs.existsSync(p));
const filterPath = (p) => "'" + p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, '') + "'"; // ffmpeg の指定の中で使える形にする
function labelFilter(textFile) {
  const font = LABEL_FONT ? `fontfile=${filterPath(LABEL_FONT)}:` : '';
  return `drawtext=${font}textfile=${filterPath(textFile)}:expansion=none:fontsize=h/22:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=8:x=12:y=12`; // expansion=none: 「%」などの記号も、そのまま出す
}
function encodeClip(info, clip, opt, ctx, outFile) {
  const dur = clip.end - clip.start;
  const whole = clip.start <= 0 && clip.end >= info.duration; // 動画まるごとのときは、長さを切らない
  const unify = !!(ctx && ctx.unify);
  const silent = unify && opt.audio && !info.hasAudio; // 音のない動画には無音をつける(つなげたとき、音がずれないように)
  const args = ['-hide_banner', '-y'];
  if (clip.start > 0) args.push('-ss', String(clip.start));
  args.push('-i', info.file);
  if (silent) args.push('-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo');
  args.push('-map', '0:v:0');
  if (opt.audio) args.push('-map', silent ? '1:a:0' : unify ? '0:a:0' : '0:a:0?');
  if (!whole) args.push('-t', String(dur));
  const vf = [];
  const rot = ROTATE_FILTER[clip.rotate || 0];
  if (rot) vf.push(rot); // 向きを変えてから、大きさを決める
  if (ctx) vf.push(scaleToFrame(ctx, clip.fit));
  else if (opt.height > 0) vf.push(`scale=-2:'min(${opt.height},ih)'`); // 元より大きくはしない
  if (clip.labelFile) vf.push(labelFilter(clip.labelFile)); // 大きさを決めたあとに、文字を入れる
  if (vf.length) args.push('-vf', vf.join(','));
  args.push('-c:v', 'libx264', '-preset', presetOf(opt), '-crf', String(opt.crf), '-pix_fmt', 'yuv420p');
  if (opt.audio) {
    args.push('-c:a', 'aac', '-b:a', '96k');
    if (unify) args.push('-ar', '44100', '-ac', '2');
  } else args.push('-an');
  if (silent) args.push('-shortest');
  args.push('-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', outFile);
  return runFfmpeg(args, dur, '書き出しに失敗しました(' + info.name + ')');
}

// 同じ設定で書き出した素材どうしを、作り直さずにそのままつなげる(速い)
function concatSegments(dir, count, outFile) {
  return new Promise((resolve, reject) => {
    const list = Array.from({ length: count }, (_, i) => `file 'seg${i}.mp4'`).join('\n') + '\n';
    fs.writeFileSync(path.join(dir, 'list.txt'), list);
    const args = ['-hide_banner', '-y', '-f', 'concat', '-i', 'list.txt', '-c', 'copy', '-movflags', '+faststart', outFile];
    const child = spawn(FFMPEG, args, { cwd: dir, windowsHide: true });
    job.child = child;
    let tail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => (tail = (tail + d).slice(-600)));
    child.on('error', reject);
    child.on('close', (code) => {
      job.child = null;
      if (job.cancel) return reject(new Error('中止しました'));
      if (code !== 0) return reject(new Error('つなげるのに失敗しました: ' + tail.trim().split('\n').pop()));
      resolve();
    });
  });
}

// つなげた動画全体の大きさを決める。sizes: 向きを変えたあとの、各素材の大きさ({ w, h })
// 横長の素材を基準にする(縦長の素材は、左右に黒い帯をつけて入れる)。横長が1つもなければ、縦が一番大きい素材に合わせる
function frameFor(sizes, height) {
  const even = (x) => Math.max(2, Math.round(x / 2) * 2);
  const landscape = sizes.filter((z) => z.w >= z.h);
  const tallest = (landscape.length ? landscape : sizes).reduce((a, b) => (b.h > a.h ? b : a));
  const H = even(height > 0 ? Math.min(height, tallest.h) : tallest.h);
  return { W: even((H * tallest.w) / tallest.h), H };
}
const turnedSize = (i, rot) => (rot === 90 || rot === 270 ? { w: i.height, h: i.width } : { w: i.width, h: i.height }); // 90度回すと、縦と横が入れ替わる

// 素材の一覧(clips)を、順番に書き出す。merge なら、1つのファイルにつなげる
async function runJob(body) {
  const clips = body.clips.map((c) => {
    const info = state.probed.get(c.file);
    return { file: c.file, start: c.start, end: Math.min(c.end, info.duration), rotate: c.rotate || 0, fit: c.fit || 'fit', info };
  });
  const n = clips.length;
  const merge = !!body.merge && n > 1;
  Object.assign(job, { running: true, cancel: false, total: n, index: 0, percent: 0, merging: false, results: [], error: null, sources: [] });
  let work = null;
  try {
    fs.mkdirSync(body.outDir, { recursive: true });
    // 同じ動画の、同じ向きの範囲だけをつなげるときは、そろえる必要がない。それ以外は、全部の大きさとコマ数をそろえる
    const uniform = clips.every((c) => c.file === clips[0].file && c.rotate === clips[0].rotate && c.fit === clips[0].fit);
    let uni = null;
    if (merge && !uniform) {
      const f = frameFor(clips.map((c) => turnedSize(c.info, c.rotate)), body.height);
      const fps = Math.round(Math.min(30, Math.max(...clips.map((c) => c.info.fps))) * 1000) / 1000;
      uni = { ...f, fps, unify: true };
    }
    const tag = uni ? `_${uni.H}p` : body.height > 0 ? `_${body.height}p` : '';
    if (merge) work = fs.mkdtempSync(path.join(body.outDir, '_作業中_')); // つなげ終わったら消す
    for (let i = 0; i < n; i++) {
      const c = clips[i];
      job.index = i;
      job.percent = 0;
      let out;
      if (merge) out = path.join(work, `seg${i}.mp4`);
      else {
        const base = path.parse(c.file).name;
        const whole = c.start <= 0 && c.end >= c.info.duration;
        out = uniquePath(path.join(body.outDir, whole ? `${base}${tag || '_変換'}.mp4` : `${base}_${stamp(c.start)}-${stamp(c.end)}${tag}.mp4`));
      }
      // 枠の入れ方を変えた素材は、それぞれの大きさの枠に入れる(つなげないとき、または同じものだけをつなげるとき)
      const ctx = uni || (c.fit !== 'fit' ? frameFor([turnedSize(c.info, c.rotate)], body.height) : null);
      if (body.label) {
        // ファイル名(拡張子なし)を、一時ファイルに書いて渡す(記号が入っていても、そのまま出るように)
        c.labelFile = path.join(os.tmpdir(), `mp4cutter_label_${process.pid}_${i}.txt`);
        fs.writeFileSync(c.labelFile, path.parse(c.file).name, 'utf8');
      }
      try {
        await encodeClip(c.info, c, body, ctx, out);
      } finally {
        if (c.labelFile) try { fs.unlinkSync(c.labelFile); } catch { /* 残っても害はない */ }
      }
      if (!merge) job.results.push({ file: out, name: path.basename(out), size: fs.statSync(out).size, dur: c.end - c.start, src: c.info.file });
      job.percent = 100;
    }
    if (merge) {
      job.merging = true;
      const files = new Set(clips.map((c) => c.file));
      const base = path.parse(clips[0].file).name;
      const name = files.size === 1 ? `${base}_結合${n}か所${tag}.mp4` : `${base}_ほか${files.size - 1}本を結合${tag}.mp4`;
      const out = uniquePath(path.join(body.outDir, name));
      await concatSegments(work, n, out);
      job.results.push({ file: out, name: path.basename(out), size: fs.statSync(out).size, dur: clips.reduce((a, c) => a + (c.end - c.start), 0) });
    }
    job.sources = [...new Set(clips.map((c) => c.file))];
  } catch (e) {
    job.error = e.message;
  } finally {
    if (work) {
      try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* 残っても害はない */ }
    }
    job.merging = false;
    job.running = false;
  }
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.setEncoding('utf8');
    req.on('data', (d) => {
      s += d;
      if (s.length > 1e6) reject(new Error('too large'));
    });
    req.on('end', () => {
      try {
        resolve(s ? JSON.parse(s) : {});
      } catch (e) {
        reject(e);
      }
    });
  });
}

// プレビュー用に、読み込んだ動画だけを返す(途中から再生できるよう Range に対応)
function serveVideo(req, res, url) {
  const info = state.probed.get(url.searchParams.get('f') || '');
  if (!info) return res.writeHead(404).end();
  const f = info.file;
  const size = fs.statSync(f).size;
  const type = MIME[path.extname(f).toLowerCase()] || 'application/octet-stream';
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  let start = 0;
  let end = size - 1;
  if (m) {
    if (m[1] !== '') start = parseInt(m[1], 10);
    if (m[2] !== '') end = parseInt(m[2], 10);
    if (m[1] === '' && m[2] !== '') {
      start = Math.max(0, size - parseInt(m[2], 10));
      end = size - 1;
    }
  }
  if (start > end || start >= size) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` });
    return res.end();
  }
  end = Math.min(end, size - 1);
  res.writeHead(m ? 206 : 200, {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
    ...(m ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
  });
  const rs = fs.createReadStream(f, { start, end });
  openStreams.add(rs);
  rs.on('close', () => openStreams.delete(rs));
  rs.on('error', () => res.destroy());
  res.on('close', () => rs.destroy());
  rs.pipe(res);
}

// ③の一覧に出す、小さな画面(範囲の最初の画面)。ffmpeg で1枚だけ取り出す(rm なども使える)
const thumbCache = new Map(); // 同じものは、作り直さない
let thumbRunning = 0;
const thumbWaiting = [];
async function makeThumb(info, sec, rot) {
  const key = info.file + '|' + sec + '|' + rot;
  if (thumbCache.has(key)) return thumbCache.get(key);
  // 一度に作るのは2枚まで(パソコンが重くならないように)
  if (thumbRunning >= 2) await new Promise((r) => thumbWaiting.push(r));
  thumbRunning++;
  try {
    const vf = (ROTATE_FILTER[rot] ? ROTATE_FILTER[rot] + ',' : '') + 'scale=160:-2';
    const args = ['-hide_banner', '-loglevel', 'error', '-ss', String(sec), '-i', info.file, '-frames:v', '1', '-vf', vf, '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '5', 'pipe:1'];
    const buf = await new Promise((resolve) => {
      const p = spawn(FFMPEG, args, { windowsHide: true });
      const chunks = [];
      p.stdout.on('data', (d) => chunks.push(d));
      p.stderr.on('data', () => {});
      p.on('error', () => resolve(null));
      p.on('close', () => resolve(chunks.length ? Buffer.concat(chunks) : null));
    });
    if (buf) {
      thumbCache.set(key, buf);
      if (thumbCache.size > 300) thumbCache.delete(thumbCache.keys().next().value);
    }
    return buf;
  } finally {
    thumbRunning--;
    const next = thumbWaiting.shift();
    if (next) next();
  }
}
async function serveThumb(res, url) {
  const info = state.probed.get(url.searchParams.get('f') || '');
  const sec = Number(url.searchParams.get('s'));
  const rot = Number(url.searchParams.get('r') || 0);
  if (!info || !FFMPEG || !(sec >= 0 && sec <= info.duration) || !ROTATIONS.includes(rot)) return res.writeHead(404).end();
  const buf = await makeThumb(info, Math.round(sec * 10) / 10, rot);
  if (!buf) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=3600' });
  res.end(buf);
}

function validateRun(b) {
  if (job.running) throw new Error('いま書き出し中です');
  if (!Array.isArray(b.clips) || b.clips.length === 0 || b.clips.length > 200) throw new Error('書き出す範囲を追加してください');
  for (const c of b.clips) {
    const info = c && typeof c.file === 'string' ? state.probed.get(c.file) : null;
    if (!info) throw new Error('動画をもう一度選んでください');
    if (!(Number.isFinite(c.start) && Number.isFinite(c.end) && c.start >= 0 && c.end > c.start && c.end <= info.duration + 1))
      throw new Error('範囲の時間が正しくありません');
    if (c.rotate !== undefined && !ROTATIONS.includes(c.rotate)) throw new Error('向きが正しくありません');
    if (c.fit !== undefined && !FITS.includes(c.fit)) throw new Error('大きさの指定が正しくありません');
  }
  if (!HEIGHTS.includes(b.height)) throw new Error('解像度が正しくありません');
  if (!(Number.isInteger(b.crf) && b.crf >= 16 && b.crf <= 40)) throw new Error('画質が正しくありません');
  if (b.speed !== undefined && !Object.hasOwn(PRESETS, b.speed)) throw new Error('処理の速さが正しくありません');
  if (typeof b.audio !== 'boolean') throw new Error('音の設定が正しくありません');
  if (b.label !== undefined && typeof b.label !== 'boolean') throw new Error('ファイル名の設定が正しくありません');
  if (typeof b.outDir !== 'string' || !path.isAbsolute(b.outDir)) throw new Error('保存先が正しくありません');
}

const server = http.createServer(async (req, res) => {
  try {
    // 他のサイトからの呼び出しを防ぐ: 宛先と合言葉を確認する
    const host = req.headers.host || '';
    if (host !== `127.0.0.1:${server.address().port}`) return res.writeHead(403).end();
    const url = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
    }
    if (url.searchParams.get('t') !== TOKEN && req.headers['x-token'] !== TOKEN) return res.writeHead(403).end();
    if (req.method === 'POST' && req.headers.origin && req.headers.origin !== `http://127.0.0.1:${server.address().port}`)
      return res.writeHead(403).end();

    if (req.method === 'GET' && url.pathname === '/video') return serveVideo(req, res, url);
    if (req.method === 'GET' && url.pathname === '/thumb') return serveThumb(res, url);
    if (req.method === 'GET' && url.pathname === '/api/status')
      return sendJson(res, 200, { running: job.running, merging: job.merging, total: job.total, index: job.index, percent: job.percent, results: job.results, error: job.error, sources: job.sources });
    if (req.method === 'GET' && url.pathname === '/api/state')
      return sendJson(res, 200, { ffmpeg: !!FFMPEG && !!FFPROBE, settings: loadSettings() });

    if (req.method !== 'POST') return res.writeHead(404).end();
    const body = await readBody(req);

    if (url.pathname === '/api/ping') {
      lastPing = Date.now();
      return sendJson(res, 200, { ok: true });
    }
    if (url.pathname === '/api/settings') {
      saveSettings(cleanSettings(body));
      return sendJson(res, 200, { ok: true });
    }
    // 動画を選ぶ(まとめて選べる)
    if (url.pathname === '/api/pick') {
      const out = await psDialog(PICK_FILES);
      if (!out) return sendJson(res, 200, { canceled: true });
      const files = out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      files.sort((a, b) => path.basename(a).localeCompare(path.basename(b), 'ja', { numeric: true })); // 初めは、ファイル名の順
      // 読める動画だけを使う。読めなかった動画は、名前と理由を知らせる(1本読めなくても、ほかは続けられるように)
      const infos = [];
      const failed = [];
      for (const f of files) {
        try {
          if (!fs.existsSync(f)) throw new Error('ファイルが見つかりません');
          const i = await probe(f);
          state.probed.set(f, i);
          infos.push(i);
        } catch (e) {
          failed.push({ name: path.basename(f), message: e.message });
        }
      }
      return sendJson(res, 200, { infos, failed });
    }
    // ファイルの場所を貼り付けて、動画を選ぶ
    if (url.pathname === '/api/setpath') {
      const f = String(body.path || '').replace(/^"|"$/g, '').trim();
      if (!VIDEO_EXT.has(path.extname(f).toLowerCase())) throw new Error('動画のファイルを指定してください');
      if (!fs.existsSync(f)) throw new Error('ファイルが見つかりません');
      const info = await probe(f);
      state.probed.set(f, info);
      return sendJson(res, 200, { info });
    }
    // 編集内容を、ファイルに保存する(動画そのものは保存しない。どの動画の、どこからどこまで、などだけ)
    if (url.pathname === '/api/saveproject') {
      const p = body.project;
      if (!p || !Array.isArray(p.videos) || !Array.isArray(p.clips)) throw new Error('保存する内容がありません');
      const name = String(body.name || '編集').replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').slice(0, 100); // ファイル名に使えない文字は _ に
      const out = await psDialog(SAVE_PROJECT, { MP4CUT_NAME: name, MP4CUT_DIR: String(body.dir || '') });
      if (!out) return sendJson(res, 200, { canceled: true });
      const data = { app: 'mp4-cutter', version: 1, savedAt: new Date().toISOString(), videos: p.videos, clips: p.clips, settings: p.settings, outDir: p.outDir };
      fs.writeFileSync(out, JSON.stringify(data, null, 2), 'utf8');
      return sendJson(res, 200, { path: out });
    }
    // 保存した編集内容を開く。動画が見つからないものは、missing で知らせる
    if (url.pathname === '/api/openproject') {
      const f = await psDialog(OPEN_PROJECT, { MP4CUT_DIR: String(body.dir || '') });
      if (!f) return sendJson(res, 200, { canceled: true });
      let p;
      try { p = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, '')); } catch { throw new Error('編集ファイルを読めませんでした'); }
      if (!p || p.app !== 'mp4-cutter' || !Array.isArray(p.videos) || !Array.isArray(p.clips)) throw new Error('このツールの編集ファイルではありません');
      const infos = [];
      const missing = [];
      for (const v of p.videos.slice(0, 200)) {
        if (typeof v !== 'string') continue;
        try {
          if (!fs.existsSync(v)) throw new Error('なし');
          const i = await probe(v);
          state.probed.set(v, i);
          infos.push(i);
        } catch { missing.push(v); }
      }
      const found = new Map(infos.map((i) => [i.file, i]));
      const clips = [];
      for (const c of p.clips.slice(0, 200)) {
        const i = c && found.get(c.file);
        if (!i || !(Number.isFinite(c.start) && Number.isFinite(c.end) && c.start >= 0 && c.end > c.start)) continue;
        clips.push({
          file: i.file, start: c.start, end: Math.min(c.end, i.duration),
          rotate: ROTATIONS.includes(c.rotate) ? c.rotate : 0, fit: FITS.includes(c.fit) ? c.fit : 'fit', auto: !!c.auto,
        });
      }
      return sendJson(res, 200, { path: f, infos, clips, missing, settings: p.settings ? cleanSettings(p.settings) : null, outDir: typeof p.outDir === 'string' ? p.outDir : '' });
    }
    if (url.pathname === '/api/pickfolder') {
      const d = await psDialog(PICK_FOLDER);
      return sendJson(res, 200, d ? { dir: d } : { canceled: true });
    }
    if (url.pathname === '/api/run') {
      validateRun(body);
      runJob(body);
      return sendJson(res, 200, { ok: true });
    }
    if (url.pathname === '/api/cancel') {
      job.cancel = true;
      if (job.child) job.child.kill();
      return sendJson(res, 200, { ok: true });
    }
    // 書き出しが終わったあと、元の動画を、ごみ箱に入れる(書き出しに使った動画だけ。書き出した動画があることを確かめてから)
    if (url.pathname === '/api/trash') {
      if (job.running || job.error || !job.results.length) throw new Error('書き出しが終わってから、使えます');
      if (!job.results.every((r) => fs.existsSync(r.file) && fs.statSync(r.file).size > 0)) throw new Error('書き出した動画が見つからないので、元の動画は残します');
      const files = Array.isArray(body.files) ? body.files : [];
      if (!files.length || !files.every((x) => typeof x === 'string' && job.sources.includes(x))) throw new Error('ごみ箱に入れる動画が正しくありません');
      // プレビューで開いている動画を閉じる(開いたままだと、ごみ箱に入れられないため)
      for (const rs of openStreams) if (files.includes(rs.path)) rs.destroy();
      await new Promise((r) => setTimeout(r, 300));
      const out = await psDialog(TRASH_FILES, { MP4CUT_FILES: JSON.stringify(files) });
      const done = [], skipped = [], failed = [];
      for (const line of out.split(/\r?\n/)) {
        const [kind, p, msg] = line.split('\t');
        if (!p) continue;
        if (kind === 'OK' && !fs.existsSync(p)) done.push(p);
        else if (kind === 'SKIP') skipped.push(p);
        else failed.push({ file: p, message: msg || 'ごみ箱に入れられませんでした' });
      }
      for (const p of done) state.probed.delete(p);
      job.sources = job.sources.filter((x) => !done.includes(x));
      return sendJson(res, 200, { done, skipped, failed });
    }
    if (url.pathname === '/api/reveal') {
      const hit = job.results.find((r) => r.file === body.file);
      if (!hit) throw new Error('対象が見つかりません');
      spawn('explorer.exe', [`/select,${hit.file}`], { windowsHide: false, detached: true }).unref();
      return sendJson(res, 200, { ok: true });
    }
    res.writeHead(404).end();
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
});

if (!FFMPEG || !FFPROBE) {
  console.error('ffmpeg が見つかりません。次のコマンドで入れてください:\n  winget install Gyan.FFmpeg');
}
server.listen(Number(process.env.PORT) || 0, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}/?t=${TOKEN}`;
  console.log('動画カット・圧縮ツールを起動しました。この黒い画面は、閉じないでください。');
  console.log(url);
  if (!process.env.NO_OPEN) spawn('cmd.exe', ['/c', 'start', '', url], { windowsHide: true, detached: true }).unref();
});
setInterval(() => {
  if (!job.running && Date.now() - lastPing > IDLE_EXIT_MS) {
    console.log('ブラウザが閉じられたので終了します。');
    process.exit(0);
  }
}, 15000).unref();
