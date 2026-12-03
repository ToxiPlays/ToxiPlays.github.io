let albums = [];
let currentAlbum = null;
let albumsDb;
let isShuffled = false;
let repeatMode = 'none'; // none, track, album
let originalOrder = [];
let settings = { defaultProducers: '', defaultWriters: '', customTags: [], nicheMode: false };
let currentLyrics = null;
let lyricsAnimationFrameId = null;

/* ===== Audio engine (Web Audio) ===== */
const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
const masterGain = audioCtx.createGain();
masterGain.gain.value = 0.7;
masterGain.connect(audioCtx.destination);

const NO_COVER = 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="100%" height="100%" fill="#ddd"/></svg>'
);

const bufferCache = new Map();  // track.id -> Promise<AudioBuffer>
let queued = [];                // [{ source, album, index, start, end, scheduledNext }]
let nowPlaying = null;          // { album, index } of the audible track
let lastActiveEntry = null;
let noMoreTracks = false;
let tickerRunning = false;
let playGen = 0;
let isSeeking = false;
let subtitleRotation = null;

function nextIndexAfter(album, i) {
    const n = album.tracks.length;
    if (repeatMode === 'track') return i;
    if (repeatMode === 'album') return (i + 1) % n;
    return i + 1 < n ? i + 1 : -1;
}

function getBuffer(track) {
    if (!bufferCache.has(track.id)) {
        const p = track.file.arrayBuffer().then(ab => audioCtx.decodeAudioData(ab));
        p.catch(() => bufferCache.delete(track.id));
        bufferCache.set(track.id, p);
    }
    return bufferCache.get(track.id);
}

// offset lets seeking start a buffer partway through
function schedule(buffer, album, index, at, offset = 0) {
    const source = audioCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(masterGain);
    source.start(at, offset);
    const entry = {
        source, album, index,
        start: at - offset,
        end: at + buffer.duration - offset,
        scheduledNext: false
    };
    queued.push(entry);
    return entry;
}

function stopQueued() {
    for (const q of queued) {
        try { q.source.stop(); } catch (_) {}
        q.source.disconnect();
    }
    queued = [];
}

function evictBuffers() {
    const keep = new Set();
    for (const q of queued) {
        keep.add(q.album.tracks[q.index].id);
        const n = nextIndexAfter(q.album, q.index);
        if (n !== -1) keep.add(q.album.tracks[n].id);
    }
    for (const id of bufferCache.keys()) {
        if (!keep.has(id)) bufferCache.delete(id);
    }
}

async function playTrack(index, album = currentAlbum) {
    const track = album.tracks[index];
    if (!track || !track.file) return;

    const gen = ++playGen;
    await audioCtx.resume();
    const buffer = await getBuffer(track);
    if (gen !== playGen) return;    // a newer click superseded this one

    stopQueued();
    noMoreTracks = false;
    lastActiveEntry = null;
    track.duration = buffer.duration;

    schedule(buffer, album, index, audioCtx.currentTime + 0.05);
    startTicker();
    topUp();
    updatePlayButton();
}

// Schedule exactly one track after the last queued one
async function topUp() {
    const last = queued[queued.length - 1];
    if (!last || last.scheduledNext) return;
    last.scheduledNext = true;

    const nextIdx = nextIndexAfter(last.album, last.index);
    if (nextIdx === -1) { noMoreTracks = true; return; }

    const buf = await getBuffer(last.album.tracks[nextIdx]).catch(() => null);
    if (!buf) { noMoreTracks = true; return; }
    if (!queued.includes(last)) return;   // queue was reset while we waited

    schedule(buf, last.album, nextIdx, last.end);
    evictBuffers();
}

function startTicker() {
    if (tickerRunning) return;
    tickerRunning = true;

    const tick = () => {
        if (!queued.length) { tickerRunning = false; return; }

        const now = audioCtx.currentTime;
        const last = queued[queued.length - 1];
        const active = queued.find(q => now >= q.start && now < q.end);
        updateSubtitleRotation(now);

        if (active) {
            if (active !== lastActiveEntry) {
                lastActiveEntry = active;
                nowPlaying = { album: active.album, index: active.index };
                onTrackStarted(active.album, active.index, active.end);
            }
            if (active === last) topUp();
            if (!isSeeking) {
                const track = active.album.tracks[active.index];
                updateSeekBar(now - active.start, track.duration);
            }
        } else if (noMoreTracks && now >= last.end) {
            closePlayer();
            tickerRunning = false;
            return;
        }

        // Drop finished entries, always keeping the last one
        queued = queued.filter(q => q === last || q.end > now);
        requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
}

function onTrackStarted(album, index, trackEnd) {
    const track = album.tracks[index];
    currentLyrics = null;
    if (window.lyricsRenderer) window.lyricsRenderer.setLines([]);
    document.getElementById('synced-lyrics').classList.add('hidden');

    const TTL = document.querySelector('.track-title');
    const STTL = document.querySelector('.track-subtitle');
    const CV = document.querySelector('.playing-cover-art');

    TTL.textContent = track.name;
    TTL.classList.toggle('explicit-track-title', track.explicit === true);

    const STTL_OPTIONS = [`Track ${index + 1} of <i>${album.title}</i>`];
    if (track.producers) STTL_OPTIONS.push(`Produced by ${track.producers}`);
    if (track.writers) STTL_OPTIONS.push(`Written by ${track.writers}`);
    STTL.innerHTML = STTL_OPTIONS[0];
    subtitleRotation = STTL_OPTIONS.length > 1
        ? { element: STTL, options: STTL_OPTIONS, index: 0, nextChangeAt: audioCtx.currentTime + 25, trackEnd }
        : null;

    CV.setAttribute('src', album.cover || NO_COVER);

    setMediaSessionMetadata(track, album);
    updatePlayButton();

    document.getElementById('audio-player').classList.remove('hidden');
    if (settings.nicheMode && track.ttmlKey) loadTTML(track.ttmlKey);
}

function updateSubtitleRotation(now) {
    if (!subtitleRotation) return;
    if (now >= subtitleRotation.trackEnd) {
        subtitleRotation = null;
        return;
    }
    while (now >= subtitleRotation.nextChangeAt) {
        subtitleRotation.index = (subtitleRotation.index + 1) % subtitleRotation.options.length;
        subtitleRotation.nextChangeAt += 25;
    }
    subtitleRotation.element.innerHTML = subtitleRotation.options[subtitleRotation.index];
}

function updateSeekBar(pos, dur) {
    const seek = document.getElementById('seek-bar');
    const pct = dur ? Math.min(100, (pos / dur) * 100) : 0;
    seek.value = pct;
    seek.style.setProperty('--progress', pct + '%');
}

// Restart the audible track at `time` seconds, keeping the queued next track
async function seekTo(time) {
    const now = audioCtx.currentTime;
    const active = queued.find(q => now >= q.start && now < q.end);
    if (!active) return;

    const { album, index } = active;
    const gen = ++playGen;
    const buffer = await getBuffer(album.tracks[index]);
    if (gen !== playGen) return;

    const offset = Math.max(0, Math.min(time, buffer.duration - 0.01));
    stopQueued();
    noMoreTracks = false;

    const entry = schedule(buffer, album, index, audioCtx.currentTime + 0.05, offset);
    lastActiveEntry = entry;
    topUp();
    updateMediaSessionPosition();
}

function getPlaybackTime() {
    const now = audioCtx.currentTime;
    const active = queued.find(q => now >= q.start && now < q.end);
    return active ? now - active.start : 0;
}

function updatePlayButton() {
    const playing = audioCtx.state === 'running';
    document.getElementById('play-pause-btn').textContent = playing ? 'Pause' : 'Play';
    setMediaSessionPlaybackState(playing ? 'playing' : 'paused');
}

function nextTrack() {
    if (!nowPlaying) return;
    const next = nextIndexAfter(nowPlaying.album, nowPlaying.index);
    if (next === -1) closePlayer();
    else playTrack(next, nowPlaying.album);
}

function prevTrack() {
    if (!nowPlaying) return;
    const { album, index } = nowPlaying;
    let prev = index - 1;
    if (prev < 0) prev = repeatMode === 'album' ? album.tracks.length - 1 : 0;
    playTrack(prev, album);
}

function closePlayer() {
    stopQueued();
    subtitleRotation = null;
    noMoreTracks = false;
    nowPlaying = null;
    lastActiveEntry = null;
    audioCtx.suspend();
    document.getElementById('audio-player').classList.add('hidden');
    document.getElementById('synced-lyrics').classList.add('hidden');
    currentLyrics = null;
    if (window.lyricsRenderer) window.lyricsRenderer.setLines([]);
    updatePlayButton();
}

function startLyricsLoop() {
    if (lyricsAnimationFrameId) cancelAnimationFrame(lyricsAnimationFrameId);
    const loop = () => {
        if (currentLyrics && window.lyricsRenderer) {
            window.lyricsRenderer.update(getPlaybackTime());
        }
        lyricsAnimationFrameId = requestAnimationFrame(loop);
    };
    loop();
}

/* ===== Transport wiring ===== */
document.getElementById('play-pause-btn').addEventListener('click', async () => {
    if (!queued.length) return;
    if (audioCtx.state === 'running') await audioCtx.suspend();
    else await audioCtx.resume();
    updatePlayButton();
});

document.getElementById('prev-btn').addEventListener('click', prevTrack);
document.getElementById('next-btn').addEventListener('click', nextTrack);

const seekBar = document.getElementById('seek-bar');
seekBar.addEventListener('input', () => {
    isSeeking = true;
    seekBar.style.setProperty('--progress', seekBar.value + '%');
});
seekBar.addEventListener('change', () => {
    isSeeking = false;
    if (!nowPlaying) return;
    const track = nowPlaying.album.tracks[nowPlaying.index];
    seekTo((seekBar.value / 100) * track.duration);
});

const volumeSlider = document.getElementById('volume-slider');   // not in the current template
if (volumeSlider) {
    volumeSlider.addEventListener('input', e => {
        masterGain.gain.value = e.target.value / 100;
    });
}

/* ===== Media Session API ===== */
const hasMediaSession = 'mediaSession' in navigator;

function setMediaSessionMetadata(track, album) {
    if (!hasMediaSession) return;
    const artwork = [];
    if (album.cover) {
        const type = album.cover.match(/^data:([^;]+)/)?.[1] || 'image/jpeg';
        artwork.push({ src: album.cover, sizes: 'any', type });
    }
    navigator.mediaSession.metadata = new MediaMetadata({
        title: `${track.name}${track.explicit === true ? ' 🅴' : ''}`,
        artist: track.writers || settings.defaultWriters || "Pandora's Box",
        album: album.title,
        artwork
    });
}

function setMediaSessionPlaybackState(state) {
    if (hasMediaSession) navigator.mediaSession.playbackState = state;
}

function updateMediaSessionPosition() {
    if (!hasMediaSession || !navigator.mediaSession.setPositionState || !nowPlaying) return;
    const duration = nowPlaying.album.tracks[nowPlaying.index].duration;
    if (!isFinite(duration) || duration <= 0) return;
    const position = Math.min(Math.max(getPlaybackTime(), 0), duration);
    try {
        navigator.mediaSession.setPositionState({ duration, playbackRate: 1, position });
    } catch (e) { /* unsupported in this browser */ }
}

function registerMediaSessionHandlers() {
    if (!hasMediaSession) return;
    const handlers = {
        play:          () => { audioCtx.resume().then(updatePlayButton); },
        pause:         () => { audioCtx.suspend().then(updatePlayButton); },
        previoustrack: () => { if (nowPlaying) prevTrack(); },
        nexttrack:     () => { if (nowPlaying) nextTrack(); },
        seekbackward:  (d) => { if (nowPlaying) seekTo(getPlaybackTime() - (d.seekOffset || 10)); },
        seekforward:   (d) => { if (nowPlaying) seekTo(getPlaybackTime() + (d.seekOffset || 10)); },
        seekto:        (d) => { if (nowPlaying && d.seekTime != null) seekTo(d.seekTime); },
        stop:          () => closePlayer()
    };
    for (const [action, handler] of Object.entries(handlers)) {
        try {
            navigator.mediaSession.setActionHandler(action, handler);
        } catch (e) { /* this browser doesn't support this action */ }
    }
}

function clearMediaSession() {
    if (!hasMediaSession) return;
    navigator.mediaSession.metadata = null;
    navigator.mediaSession.playbackState = 'none';
    for (const action of ['play', 'pause', 'previoustrack', 'nexttrack',
                          'seekbackward', 'seekforward', 'seekto', 'stop']) {
        try { navigator.mediaSession.setActionHandler(action, null); } catch (e) {}
    }
}
/* ===== end audio engine ===== */

const savedSettings = localStorage.getItem('settings');
if (savedSettings) {
    Object.assign(settings, JSON.parse(savedSettings));
}

const albumsDbRequest = indexedDB.open('AlbumsMetaDB', 1);
albumsDbRequest.onupgradeneeded = (event) => {
    albumsDb = event.target.result;
    if (!albumsDb.objectStoreNames.contains('albums')) {
        albumsDb.createObjectStore('albums', { keyPath: 'id' });
    }
};
albumsDbRequest.onsuccess = (event) => {
    albumsDb = event.target.result;
    migrateAlbumsFromLocalStorageIfNeeded().then(() => {
        loadAlbumsFromDb();
    });
};
albumsDbRequest.onerror = (event) => {
    console.error('Albums IndexedDB error:', event.target.error);
};

async function migrateAlbumsFromLocalStorageIfNeeded() {
    const localAlbums = localStorage.getItem('albums');
    if (localAlbums) {
        try {
            const parsed = JSON.parse(localAlbums);
            if (Array.isArray(parsed)) {
                for (const album of parsed) {
                    await saveAlbumToDb(album);
                }
                localStorage.removeItem('albums');
                console.log('Migrated albums from localStorage to IndexedDB.');
            }
        } catch (e) {
            console.error('Error migrating albums:', e);
        }
    }
}

function saveAlbumToDb(album) {
    return new Promise((resolve, reject) => {
        const tx = albumsDb.transaction(['albums'], 'readwrite');
        const store = tx.objectStore('albums');
        store.put(album);
        tx.oncomplete = resolve;
        tx.onerror = reject;
    });
}

function deleteAlbumFromDb(albumId) {
    return new Promise((resolve, reject) => {
        const tx = albumsDb.transaction(['albums'], 'readwrite');
        const store = tx.objectStore('albums');
        store.delete(albumId);
        tx.oncomplete = resolve;
        tx.onerror = reject;
    });
}

function loadAlbumsFromDb() {
    const tx = albumsDb.transaction(['albums'], 'readonly');
    const store = tx.objectStore('albums');
    const req = store.getAll();
    req.onsuccess = () => {
        albums = req.result || [];
        loadFilesForAlbums();
    };
    req.onerror = (e) => {
        console.error('Error loading albums from db:', e);
    };
}

// Check if first visit
if (!localStorage.getItem('hasSeenHelp')) {
    setTimeout(()=>{
        document.getElementById('help-modal').classList.remove('hidden');
        document.getElementById('help-modal').classList.add('show');
        localStorage.setItem('hasSeenHelp', 'true');
    }, 500);
}

let db;
const dbRequest = indexedDB.open('AlbumTracksDB', 1);
dbRequest.onupgradeneeded = (event) => {
    db = event.target.result;
    if (!db.objectStoreNames.contains('files')) {
        db.createObjectStore('files');
    }
};
dbRequest.onsuccess = (event) => {
    db = event.target.result;
    loadFilesForAlbums();
};
dbRequest.onerror = (event) => {
    console.error('IndexedDB error:', event.target.error);
};

function storeFile(key, file) {
    const transaction = db.transaction(['files'], 'readwrite');
    const store = transaction.objectStore('files');
    store.put(file, key);
}

// Map agent IDs (v1, v2, v3, etc.) to highlight colors
const agentColors = {
    v1: '#0087ff',      // Current (blue)
    v2: '#ff1493',      // Hot pink
    v3: '#6a0dad',      // Deep purple
    v4: '#c27210',      // Orange
    v5: '#006400',      // Dark green
    v6: '#8b4513',      // Brown
};

function getAgentColor(agent) {
    if (agentColors[agent]) {
        return agentColors[agent];
    }
    
    // Extract version number and loop
    const match = agent.match(/v(\d+)/);
    if (match) {
        const versionNum = parseInt(match[1]);
        const colorArray = ['#0087ff', '#ff1493', '#6a0dad', '#7e7aff', '#006400', '#8b4513', '#ce99ff', '#607d8b'];
        const loopedIndex = ((versionNum - 1) % colorArray.length);
        return colorArray[loopedIndex];
    }
    
    return '#0087ff'; // Default fallback
}

function loadTTML(ttmlKey) {
    getFile(ttmlKey).then(file => {
        if (file) {
            const reader = new FileReader();
            reader.onload = (e) => {
                try {
                    const parser = new DOMParser();
                    const xmlDoc = parser.parseFromString(e.target.result, 'text/xml');
                    
                    if (xmlDoc.getElementsByTagName('parsererror').length) {
                        console.error('Error parsing TTML file');
                        return;
                    }
                    
                    // Load agent names from metadata
                    const agentNames = {};
                    const agents = xmlDoc.getElementsByTagNameNS('http://www.w3.org/ns/ttml#metadata', 'agent');
                    Array.from(agents).forEach(agent => {
                        const agentId = agent.getAttribute('xml:id');
                        if (agentId) {
                            const nameEl = agent.getElementsByTagNameNS('http://www.w3.org/ns/ttml#metadata', 'name')[0];
                            if (nameEl) {
                                agentNames[agentId] = nameEl.textContent.trim();
                                console.log(`Found agent: ${agentId} = ${nameEl.textContent.trim()}`);
                            }
                        }
                    });
                    
                    const paragraphs = xmlDoc.querySelectorAll('p');
                    currentLyrics = [];
                    
                    paragraphs.forEach(p => {
                        const begin = p.getAttribute('begin');
                        const end = p.getAttribute('end');
                        const agent = p.getAttribute('ttm:agent') || 'v1';
                        
                        if (begin && end) {
                            // Parse child nodes preserving text nodes for proper spacing (syllable sync)
                            const mainSpans = [];
                            const bgSpans = [];
                            
                            // Walk the DOM, collecting spans and text nodes to preserve spacing
                            for (let i = 0; i < p.childNodes.length; i++) {
                                const node = p.childNodes[i];
                                if (node.nodeType === Node.ELEMENT_NODE && node.tagName === 'span') {
                                    const spanBegin = node.getAttribute('begin');
                                    const spanEnd = node.getAttribute('end');
                                    
                                    if (node.getAttribute('ttm:role') === 'x-bg') {
                                        // This is an ad-lib wrapper - extract only direct span children
                                        const bgChildren = Array.from(node.children).filter(child => child.tagName === 'span');
                                        for (let bgIdx = 0; bgIdx < bgChildren.length; bgIdx++) {
                                            const bgChild = bgChildren[bgIdx];
                                            const bgChildBegin = bgChild.getAttribute('begin');
                                            const bgChildEnd = bgChild.getAttribute('end');
                                            const nextBgNode = node.childNodes[Array.from(node.childNodes).indexOf(bgChild) + 1];
                                            const hasTrailingSpace = nextBgNode && nextBgNode.nodeType === Node.TEXT_NODE && /\s/.test(nextBgNode.textContent);
                                            
                                            if (bgChildBegin && bgChildEnd) {
                                                bgSpans.push({
                                                    text: bgChild.textContent,
                                                    begin: parseTimeToSeconds(bgChildBegin),
                                                    end: parseTimeToSeconds(bgChildEnd),
                                                    isBackground: true,
                                                    hasTrailingSpace: hasTrailingSpace
                                                });
                                            }
                                        }
                                    } else if (!node.getAttribute('ttm:role') && spanBegin && spanEnd) {
                                        // Check if next sibling is a text node with whitespace
                                        const nextNode = p.childNodes[i + 1];
                                        const hasTrailingSpace = nextNode && nextNode.nodeType === Node.TEXT_NODE && /\s/.test(nextNode.textContent);
                                        
                                        mainSpans.push({
                                            text: node.textContent,
                                            begin: parseTimeToSeconds(spanBegin),
                                            end: parseTimeToSeconds(spanEnd),
                                            isBackground: false,
                                            hasTrailingSpace: hasTrailingSpace
                                        });
                                    }
                                }
                            }
                            
                            currentLyrics.push({
                                mainSpans: mainSpans,
                                bgSpans: bgSpans,
                                begin: parseTimeToSeconds(begin),
                                end: parseTimeToSeconds(end),
                                agent: agent,
                                agentName: agentNames[agent] || null
                            });
                        }
                    });
                    
                    // Determine which lines start a new agent (for the name tag)
                    currentLyrics.forEach((line, i) => {
                        line.showAgentTag = i === 0 || line.agent !== currentLyrics[i - 1].agent;
                    });

                    if (!window.lyricsRenderer) {
                        window.lyricsRenderer = new LyricsRenderer(
                            document.getElementById('synced-lyrics'),
                            document.getElementById('lyrics-viewport')
                        );
                    }
                    window.lyricsRenderer.setLines(currentLyrics);

                    document.getElementById('synced-lyrics').classList.remove('hidden');
                } catch (error) {
                    console.error('Error processing TTML:', error);
                }
            };
            reader.onerror = (e) => {
                console.error(`Error reading TTML file: ${e}`);
            };
            reader.readAsText(file);
        }
    }).catch(() => {
        console.log('No TTML file found');
    });
}

/**
 * LyricsRenderer draws lyric lines in a scrolling, context-aware box:
 *  - all currently-active lines, plus up to 3 lines of context before/after
 *  - the box re-centers so the combined center of the active lines sits at
 *    the box's vertical center
 *  - non-active context lines are blurred proportional to their distance
 *    (in lines) from the active group
 *  - the box grows past its 5em minimum only when the active lines
 *    themselves don't fit, peeking half of the nearest context line
 *  - during dead air the display freezes on the last-sung lines, then
 *    eases (ease-in-out) into the next line over the last <=1s of the gap;
 *    for near-immediate transitions (<0.5s gap) it eases out into the new
 *    line over 10% of that line's duration, starting the instant it begins
 *  - individual tokens rise from a -2px offset to 0px over their own span
 */
class LyricsRenderer {
    constructor(boxEl, viewportEl) {
        this.box = boxEl;
        this.viewport = viewportEl;
        this.minHeightEm = 5;
        this.contextSpan = 3;
        this.setLines([]);
    }

    setLines(lines) {
        this.lines = lines || [];
        this.viewport.innerHTML = '';
        this.groupEls = new Map(); // lineIndex -> { container, spans, bgSpans, isNew }
        this.targetIndices = [];
        this.targetKey = '';
        this.lastNonEmptyIndices = [];
        this.scrollArmed = false;
        this.currentGapId = null;
        this._lastTime = 0;
        this.box.style.transition = 'none';
        this.box.style.height = '';
        void this.box.offsetHeight;
        this.box.style.transition = '';
    }

    getRealActiveIndices(t) {
        const out = [];
        for (let i = 0; i < this.lines.length; i++) {
            const l = this.lines[i];
            if (t >= l.begin && t < l.end) out.push(i);
        }
        return out;
    }

    // The next line(s) to start after time t (all lines sharing the nearest upcoming begin)
    getNextGroup(t) {
        let minBegin = Infinity;
        for (const l of this.lines) {
            if (l.begin > t && l.begin < minBegin) minBegin = l.begin;
        }
        if (minBegin === Infinity) return null;
        const indices = [];
        this.lines.forEach((l, i) => {
            if (Math.abs(l.begin - minBegin) < 0.001) indices.push(i);
        });
        return { indices, begin: minBegin };
    }

    update(t) {
        if (!this.lines.length) return;
        this._lastTime = t;
        const realActive = this.getRealActiveIndices(t);

        if (realActive.length > 0) {
            this.scrollArmed = false;
            this.currentGapId = null;
            this.lastNonEmptyIndices = realActive;

            const realKey = realActive.join(',');
            if (realKey !== this.targetKey) {
                const alreadyCentered = this.targetIndices.length === realActive.length &&
                    realActive.every(i => this.targetIndices.includes(i));
                if (alreadyCentered) {
                    // We already pre-scrolled here during the gap; just lock it in.
                    this._applyTarget(realActive, 0.001, 'linear');
                } else {
                    // No (or too little) dead air: ease out into the new line as it starts,
                    // over 10% of its own duration.
                    const lineDur = Math.max(...realActive.map(i => this.lines[i].end - this.lines[i].begin));
                    const dur = Math.max(0.05, lineDur * 0.1);
                    this._applyTarget(realActive, dur, 'ease-out');
                }
            }
        } else {
            const next = this.getNextGroup(t);
            if (next) {
                const gapStart = this.lastNonEmptyIndices.length
                    ? Math.max(...this.lastNonEmptyIndices.map(i => this.lines[i].end))
                    : 0;
                this._maybeArmGapScroll(t, next, gapStart);
            }
            // else: trailing dead air after the last line - stay frozen on the last group.
        }

        this._updateTokens(t);
    }

    _maybeArmGapScroll(t, next, gapStart) {
        const gapId = next.indices.join(',');
        if (this.currentGapId !== gapId) {
            this.currentGapId = gapId;
            this.scrollArmed = false;
        }
        const gapDuration = next.begin - gapStart;
        if (gapDuration < 0.5) return; // handled by the ease-out-on-start path instead
        if (this.scrollArmed) return;

        const scrollDuration = Math.min(1, gapDuration);
        const scrollStart = next.begin - scrollDuration;
        if (t >= scrollStart) {
            this.scrollArmed = true;
            this._applyTarget(next.indices, scrollDuration, 'ease-in-out');
        }
    }

    _applyTarget(indices, durationSeconds, easing) {
        this.targetIndices = indices.slice();
        this.targetKey = indices.join(',');
        this._layout(indices, durationSeconds, easing);
    }

    _createLineElement(idx) {
        const line = this.lines[idx];
        const highlightColor = getAgentColor(line.agent);
        const container = document.createElement('div');
        container.className = 'lyric-line-group';

        if (line.showAgentTag && line.agentName) {
            const tag = document.createElement('span');
            tag.className = 'lyric-agent-tag';
            tag.style.color = highlightColor;
            tag.textContent = line.agentName;
            container.appendChild(tag);
        }

        const lineEl = document.createElement('p');
        lineEl.className = 'lyric-line';
        const spanRefs = [];

        line.mainSpans.forEach(spanData => {
            const el = document.createElement('span');
            el.className = 'lyric-token';
            el.textContent = spanData.text;
            lineEl.appendChild(el);
            spanRefs.push({ el, begin: spanData.begin, end: spanData.end, color: highlightColor });
            if (spanData.hasTrailingSpace) lineEl.appendChild(document.createTextNode(' '));
        });

        const bgRefs = [];
        if (line.bgSpans && line.bgSpans.length) {
            const bgEl = document.createElement('span');
            bgEl.className = 'bg-line';
            line.bgSpans.forEach(spanData => {
                const el = document.createElement('span');
                el.className = 'lyric-token';
                el.textContent = spanData.text;
                bgEl.appendChild(el);
                bgRefs.push({ el, begin: spanData.begin, end: spanData.end, color: highlightColor });
                if (spanData.hasTrailingSpace) bgEl.appendChild(document.createTextNode(' '));
            });
            lineEl.appendChild(bgEl);
        }

        container.appendChild(lineEl);
        this.viewport.appendChild(container);
        this.groupEls.set(idx, { container, spans: spanRefs, bgSpans: bgRefs, isNew: true, removalTimer: null });
    }

    _layout(targetIndices, duration, easing) {
        const n = this.lines.length;
        const earliest = Math.min(...targetIndices);
        const latest = Math.max(...targetIndices);

        const windowIndices = [];
        for (let i = Math.max(0, earliest - this.contextSpan); i < earliest; i++) windowIndices.push(i);
        for (const i of targetIndices) windowIndices.push(i);
        for (let i = latest + 1; i <= Math.min(n - 1, latest + this.contextSpan); i++) windowIndices.push(i);

        // Lines still mounted from a previous layout that have now fallen outside the window
        // don't vanish - they keep riding the same motion out and only get cleaned up once
        // their exit transition has had time to actually finish, so the whole thing reads as
        // one continuous scroll rather than lines popping in and out.
        const bufferIndices = [];
        for (const idx of this.groupEls.keys()) {
            if (windowIndices.includes(idx)) continue;
            const dist = idx < earliest ? earliest - idx : idx - latest;
            if (dist <= this.contextSpan + 2) {
                bufferIndices.push(idx);
            } else {
                // Safety net for a jump big enough to skip past the buffer entirely.
                this.groupEls.get(idx).container.remove();
                this.groupEls.delete(idx);
            }
        }

        for (const idx of windowIndices) {
            if (!this.groupEls.has(idx)) this._createLineElement(idx);
        }

        const layoutIndices = Array.from(new Set([...windowIndices, ...bufferIndices])).sort((a, b) => a - b);

        // Natural (unshifted) stacking order, top to bottom, across window + still-exiting lines
        let cumTop = 0;
        const tops = {};
        const heights = {};
        for (const idx of layoutIndices) {
            const h = this.groupEls.get(idx).container.offsetHeight;
            heights[idx] = h;
            tops[idx] = cumTop;
            cumTop += h;
        }

        const activeTop = tops[earliest];
        const activeBottom = tops[latest] + heights[latest];
        const activeHeight = activeBottom - activeTop;
        const activeCenter = (activeTop + activeBottom) / 2;

        const minHeightPx = parseFloat(getComputedStyle(this.box).fontSize) * this.minHeightEm;
        let boxHeight = minHeightPx;
        if (activeHeight > minHeightPx) {
            const beforeIdx = earliest - 1;
            const afterIdx = latest + 1;
            const peekTop = windowIndices.includes(beforeIdx) ? heights[beforeIdx] / 2 : 0;
            const peekBottom = windowIndices.includes(afterIdx) ? heights[afterIdx] / 2 : 0;
            boxHeight = activeHeight + peekTop + peekBottom;
        }

        const shift = boxHeight / 2 - activeCenter;
        const transition = `transform ${duration}s ${easing}, opacity ${duration}s ${easing}, filter 0.4s ease`;

        for (const idx of layoutIndices) {
            const entry = this.groupEls.get(idx);
            const el = entry.container;
            const finalTop = tops[idx] + shift;
            const bottom = finalTop + heights[idx];
            const isWindow = windowIndices.includes(idx);
            const isTarget = targetIndices.includes(idx);

            if (entry.removalTimer) {
                clearTimeout(entry.removalTimer);
                entry.removalTimer = null;
            }

            if (!isWindow) {
                // Exiting: keep riding the same motion out of view, then clean up afterwards.
                el.style.transition = transition;
                el.style.transform = `translateY(${finalTop}px)`;
                this._scheduleRemoval(idx, el, duration);
                continue;
            }

            if (!isTarget && (bottom < 0 || finalTop > boxHeight)) {
                // A context line that would never actually be visible - just don't draw it.
                el.remove();
                this.groupEls.delete(idx);
                continue;
            }

            let dist = 0;
            if (idx < earliest) dist = earliest - idx;
            else if (idx > latest) dist = idx - latest;

            if (entry.isNew) {
                // Ease newly-entering lines in from just outside the box, in the direction
                // they're entering from, so they join the same overall motion.
                const startTop = idx > latest ? boxHeight : (idx < earliest ? -heights[idx] : finalTop);
                el.style.transition = 'none';
                el.style.transform = `translateY(${startTop}px)`;
                el.style.filter = `blur(${dist}px)`;
                void el.offsetHeight; // force reflow so the jump to startTop actually applies first
                entry.isNew = false;
            }

            el.style.transition = transition;
            el.style.transform = `translateY(${finalTop}px)`;
            el.style.filter = `blur(${dist}px)`;
        }

        this.box.style.transition = `height ${duration}s ${easing}`;
        this.box.style.height = `${boxHeight}px`;
    }

    _scheduleRemoval(idx, el, duration) {
        const entry = this.groupEls.get(idx);
        if (!entry) return;
        entry.removalTimer = setTimeout(() => {
            const current = this.groupEls.get(idx);
            if (current && current.container === el) {
                el.remove();
                this.groupEls.delete(idx);
            }
        }, Math.max(50, duration * 1000) + 80);
    }

    _updateTokens(t) {
        for (const entry of this.groupEls.values()) {
            this._updateSpanGroup(entry.spans, t);
            this._updateSpanGroup(entry.bgSpans, t);
        }
    }

    _updateSpanGroup(spans, t) {
        for (const s of spans) {
            let progress;
            if (t < s.begin) progress = 0;
            else if (t >= s.end) progress = 1;
            else progress = (t - s.begin) / (s.end - s.begin);

            const risenProgress = 1 - Math.pow(1 - progress, 3); // ease-out cubic
            s.el.style.transform = `translateY(${-2 * (1 - risenProgress)}px)`;

            if (progress <= 0) {
                s.el.style.background = 'none';
                s.el.style.webkitTextFillColor = '';
                s.el.style.color = '#333';
            } else if (progress >= 1) {
                s.el.style.background = 'none';
                s.el.style.webkitTextFillColor = '';
                s.el.style.color = s.color;
            } else {
                const pct = (progress * 100).toFixed(2);
                s.el.style.color = '';
                s.el.style.webkitTextFillColor = 'transparent';
                s.el.style.background = `linear-gradient(90deg, ${s.color} 0%, ${s.color} ${pct}%, #333 ${pct}%, #333 100%)`;
                s.el.style.backgroundClip = 'text';
                s.el.style.webkitBackgroundClip = 'text';
            }
        }
    }
}

function getFile(key) {
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(['files'], 'readonly');
        const store = transaction.objectStore('files');
        const request = store.get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

function loadFilesForAlbums() {
    const promises = [];
    albums.forEach(album => {
        album.tracks.forEach(track => {
            if (track.fileKey) {
                promises.push(getFile(track.fileKey).then(file => {
                    track.file = file;
                }).catch(() => {
                    // File not found, perhaps deleted
                }));
            }
            if (track.ttmlKey) {
                promises.push(getFile(track.ttmlKey).then(file => {
                    track.ttmlFile = file;
                }).catch(() => {
                    // TTML file not found
                }));
            }
        });
    });
    Promise.all(promises).then(() => {
        renderAlbums();
    });
}


function saveToStorage() {
    // Save all albums to IndexedDB
    if (albumsDb) {
        albums.forEach(album => {
            // Remove file/ttmlFile from tracks before saving
            const cleanAlbum = {
                ...album,
                tracks: album.tracks.map(track => ({
                    ...track,
                    file: undefined,
                    ttmlFile: undefined
                }))
            };
            saveAlbumToDb(cleanAlbum);
        });
    }
    localStorage.setItem('settings', JSON.stringify(settings));
}

function renderAlbums() {
    const container = document.getElementById('albums-container');
    container.innerHTML = '';
    document.getElementById("no-album-msg").classList.toggle('hidden', albums.length > 0);
    albums.forEach(album => {
        const totalDuration = album.tracks
            .filter(t => t.file && t.duration)
            .reduce((sum, t) => sum + t.duration, 0);
        
        const durationStr = totalDuration > 0 ? ` • ${formatTime(totalDuration)}` : '';
        
        const card = document.createElement('div');
        card.className = 'album-card';
        card.innerHTML = `
            <img src="${album.cover || 'data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMjAwIiBoZWlnaHQ9IjIwMCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48cmVjdCB3aWR0aD0iMTAwJSIgaGVpZ2h0PSIxMDAlIiBmaWxsPSIjZGRkIi8+PHRleHQgeD0iNTAlIiB5PSI1MCUiIGZvbnQtc2l6ZT0iMTgiIGZpbGw9IiM5OTkiIHRleHQtYW5jaG9yPSJtaWRkbGUiIGR5PSIuM2VtIj5ObyBDb3ZlcjwvdGV4dD48L3N2Zz4='}" alt="Cover">
            <h3>${album.title}</h3>
            <p>${album.tracks.length} track${album.tracks.length === 1 ? "" : "s"}${durationStr}</p>
            <button class="delete-album-btn hidden">Delete</button>
        `;
        card.addEventListener('click', (e) => {
            if (!e.target.classList.contains('delete-album-btn')) {
                openAlbum(album);
            }
        });
        card.querySelector('.delete-album-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            if (confirm('Delete this album?')) {
                albums = albums.filter(a => a.id !== album.id);
                renderAlbums();
                saveToStorage();
            }
        });
        container.appendChild(card);
    });
}

function openAlbum(album) {
    currentAlbum = album;
    const titleElement = document.getElementById('modal-album-title');
    titleElement.textContent = album.title;
    titleElement.addEventListener('dblclick', () => editAlbumTitle(titleElement));
    document.getElementById('modal-cover-img').src = album.cover || 'data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMjAwIiBoZWlnaHQ9IjIwMCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48cmVjdCB3aWR0aD0iMTAwJSIgaGVpZ2h0PSIxMDAlIiBmaWxsPSIjZGRkIi8+PHRleHQgeD0iNTAlIiB5PSI1MCUiIGZvbnQtc2l6ZT0iMTgiIGZpbGw9IiM5OTkiIHRleHQtYW5jaG9yPSJtaWRkbGUiIGR5PSIuM2VtIj5ObyBDb3ZlcjwvdGV4dD48L3N2Zz4=';
    renderModalTracks();
    document.getElementById('album-modal').classList.remove('hidden');
    document.getElementById('album-modal').classList.add('show');
}

function editAlbumTitle(titleElement) {
    const input = document.createElement('input');
    input.type = 'text';
    input.value = titleElement.textContent;
    input.style.fontSize = '24px';
    input.style.fontWeight = 'bold';
    input.style.border = 'none';
    input.style.outline = 'none';
    input.style.background = 'transparent';
    input.style.width = '100%';
    titleElement.replaceWith(input);
    input.focus();
    input.select();

    const saveTitle = () => {
        const newTitle = input.value.trim();
        if (newTitle) {
            currentAlbum.title = newTitle;
            titleElement.textContent = newTitle;
            input.replaceWith(titleElement);
            saveToStorage();
            renderAlbums(); // Update the album card
        } else {
            input.replaceWith(titleElement);
        }
    };

    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            saveTitle();
        } else if (e.key === 'Escape') {
            input.replaceWith(titleElement);
        }
    });

    input.addEventListener('blur', saveTitle);
}

function renderModalTracks() {
    const container = document.getElementById('modal-tracks-container');
    container.innerHTML = '';
    
    const allMissing = currentAlbum.tracks.every(t => !t.file);
    const massImportBtn = document.getElementById('mass-import-btn');
    if (allMissing && currentAlbum.tracks.length >= 2) {
        massImportBtn.classList.remove('hidden');
    } else {
        massImportBtn.classList.add('hidden');
    }
    
    currentAlbum.tracks.forEach((track, index) => {
        const missing = !track.file;
        const item = document.createElement('div');
        item.className = `track-item${missing ? ' missing-track' : ''}`;
        item.draggable = !missing;
        item.title = missing ? 'Audio file missing. Restore the file to play or download this track.' : '';
        const durationStr = track.duration ? formatTime(track.duration) : 'N/A';
        item.innerHTML = `
            <span class="track-number">${index + 1}.</span>
            <div class="track-details">
                <div class="track-name">${track.name}${track.explicit ? ' <span class="explicit-badge">Explicit</span>' : ''}</div>
                <div class="track-meta">${durationStr === "N/A" ? "" : durationStr + " | "}Producers: ${track.producers || 'N/A'} | Writers: ${track.writers || 'N/A'}</div>
                ${track.tags ? `<div class="track-tags">${track.tags.map(tag => `<span class="tag ${tag.toLowerCase().replace(/\s+/g, '-')}">${tag}</span>`).join('')}</div>` : ''}
            </div>
            <div class="track-actions">
                ${missing ? '' : '<button class="play-btn">Play</button>'}
                <button class="edit-btn">Edit</button>
                ${missing ? '<button class="restore-btn">Restore File</button>' : '<button class="download-btn">Download</button>'}
                <button class="delete-btn">Delete</button>
            </div>
        `;
        item.addEventListener('dragstart', (e) => {
            if (!missing) {
                e.dataTransfer.setData('text/plain', index);
                item.classList.add('dragging');
            }
        });
        item.addEventListener('dragend', () => {
            item.classList.remove('dragging');
        });
        if (!missing) {
            item.querySelector('.play-btn').addEventListener('click', (e) => {
                e.stopPropagation();
                playTrack(index);
            });
        }
        item.querySelector('.edit-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            editTrack(index);
        });
        if (!missing) {
            item.querySelector('.download-btn').addEventListener('click', (e) => {
                e.stopPropagation();
                downloadTrack(track);
            });
        }
        item.querySelector('.delete-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            deleteTrack(index);
        });
        if (missing) {
            item.querySelector('.restore-btn').addEventListener('click', (e) => {
                e.stopPropagation();
                restoreTrackFile(index);
            });
        }
        container.appendChild(item);
    });
    container.addEventListener('dragover', (e) => e.preventDefault());
    container.addEventListener('drop', (e) => {
        e.preventDefault();
        const fromIndex = parseInt(e.dataTransfer.getData('text/plain'));
        const toIndex = Array.from(container.children).indexOf(e.target.closest('.track-item'));
        if (fromIndex !== toIndex && toIndex !== -1) {
            const [moved] = currentAlbum.tracks.splice(fromIndex, 1);
            currentAlbum.tracks.splice(toIndex, 0, moved);
            renderModalTracks();
            saveToStorage();
        }
    });
};

function formatTime(seconds) {
    const minutes = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function parseTimeToSeconds(timeStr) {
    const parts = timeStr.split(':');
    if (parts.length === 2) {
        return parseInt(parts[0]) * 60 + parseFloat(parts[1]);
    } else if (parts.length === 3) {
        return parseInt(parts[0]) * 3600 + parseInt(parts[1]) * 60 + parseFloat(parts[2]);
    }
    return 0; // fallback
}

async function stripTTMLBackgroundSpans(file) {
    const text = await file.text();
    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(text, 'text/xml');
    if (xmlDoc.getElementsByTagName('parsererror').length) {
        return file;
    }
    const spans = Array.from(xmlDoc.getElementsByTagName('span'));
    spans.forEach(span => {
        if (span.getAttribute('ttm:role') === 'x-bg') {
            span.remove();
        }
    });
    const cleaned = new XMLSerializer().serializeToString(xmlDoc);
    return new File([cleaned], file.name, { type: file.type || 'application/xml' });
}

function editTrack(index) {
    const track = currentAlbum.tracks[index];
    document.getElementById('track-name').value = track.name;
    document.getElementById('track-producers').value = track.producers || settings.defaultProducers;
    document.getElementById('track-writers').value = track.writers || settings.defaultWriters;
    document.getElementById('track-notes').value = track.notes || '';
    document.getElementById('track-explicit').checked = !!track.explicit;
    
    // Show/hide niche mode fields
    const nichtModeFields = document.getElementById('niche-mode-fields');
    if (settings.nicheMode) {
        nichtModeFields.classList.remove('hidden');
    } else {
        nichtModeFields.classList.add('hidden');
    }

    const fileNameEl = document.getElementById('current-file-name');
    if (track.file) {
        fileNameEl.textContent = `Current: ${track.originalName || 'Audio file'}`;
    } else {
        fileNameEl.textContent = 'No audio file';
    }
    
    renderTagOptions(track.tags || []);

    const fileInput = document.getElementById('track-file-upload');
    const uploadBtn = document.getElementById('track-file-upload-btn');

    uploadBtn.onclick = (e) => {
        e.preventDefault();
        fileInput.click();
    };
    
    fileInput.onchange = async (e) => {
        const newFile = e.target.files[0];
        if (!newFile) return;
        if (!newFile.type.startsWith('audio/')) {
            alert('Please select a valid audio file');
            return;
        }
        if (track.fileKey) {
            db.transaction(['files'], 'readwrite').objectStore('files').delete(track.fileKey);
        }
        track.file = newFile;
        track.originalName = newFile.name;
        track.fileKey = track.fileKey || `${currentAlbum.id}-${track.id}`;
        storeFile(track.fileKey, newFile);
        
        try {
            track.duration = (await getBuffer(track)).duration;
        } catch (err) {
            console.error('Could not decode new file:', err);
        }
        saveToStorage();

        fileNameEl.textContent = `Current: ${newFile.name}`;
        fileInput.value = '';
    };
    
    document.getElementById('track-modal').classList.remove('hidden');
    document.getElementById('track-modal').classList.add('show');
    document.getElementById('track-form').onsubmit = async (e) => {
        e.preventDefault();
        track.name = document.getElementById('track-name').value;
        track.producers = document.getElementById('track-producers').value;
        track.writers = document.getElementById('track-writers').value;
        track.notes = document.getElementById('track-notes').value;
        track.explicit = document.getElementById('track-explicit').checked;
        track.tags = Array.from(document.querySelectorAll('#tag-options input:checked')).map(cb => cb.value);
        
        // Handle TTML file upload if niche mode is enabled
        const ttmlInput = document.getElementById('track-ttml');
        if (settings.nicheMode && ttmlInput.files.length > 0) {
            const ttmlFile = ttmlInput.files[0];
            track.ttmlFile = ttmlFile;
            track.ttmlKey = track.ttmlKey || `${currentAlbum.id}-${track.id}-ttml`;
            storeFile(track.ttmlKey, ttmlFile);
        }
        
        renderModalTracks();
        saveToStorage();
        ttmlInput.value = '';
        closeModal('track-modal');
    };
}

function renderTagOptions(selectedTags) {
    const container = document.getElementById('tag-options');
    const defaultTags = [
        'Final Master', 'Final Mix', 'Clearance Required', 'Mastering Required', 'Mixing Required',
        'Demo Version', 'Unfinished', 'Reference Track', 'Instrumental', 'Vocals Only',
        'Performance Track', 'Open Verse',
        'Radio Edit'
    ];
    const allTags = [...defaultTags, ...settings.customTags];
    container.innerHTML = '';
    allTags.forEach(tag => {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = tag;
        input.checked = selectedTags.includes(tag);
        label.appendChild(input);
        label.appendChild(document.createTextNode(' ' + tag));
        container.appendChild(label);
    });
}

function deleteTrack(index) {
    const track = currentAlbum.tracks[index];
    if (confirm('Delete this track?')) {
        if (track.fileKey) {
            const transaction = db.transaction(['files'], 'readwrite');
            const store = transaction.objectStore('files');
            store.delete(track.fileKey);
        }
        currentAlbum.tracks.splice(index, 1);
        renderModalTracks();
        saveToStorage();
    }
}

function downloadTrack(track) {
    if (!track.file) return;
    const url = URL.createObjectURL(track.file);
    const a = document.createElement('a');
    a.href = url;
    a.download = track.originalName || `${track.name}.mp3`;
    a.click();
}

function restoreTrackFile(index) {
    const track = currentAlbum.tracks[index];
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'audio/*';
    input.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (file) {
            track.file = file;
            track.originalName = track.originalName || file.name;
            track.fileKey = track.fileKey || `${currentAlbum.id}-${track.id}`;
            storeFile(track.fileKey, file);
            renderModalTracks();
            saveToStorage();
        }
    });
    input.click();
}


function deleteAlbum() {
    if (confirm('Delete this album?')) {
        currentAlbum.tracks.forEach(track => {
            if (track.fileKey) {
                const transaction = db.transaction(['files'], 'readwrite');
                const store = transaction.objectStore('files');
                store.delete(track.fileKey);
            }
        });
        const albumId = currentAlbum.id;
        albums = albums.filter(a => a.id !== albumId);
        deleteAlbumFromDb(albumId).then(() => {
            renderAlbums();
            saveToStorage();
            closeModal('album-modal');
        });
    }
}

function renderCustomTags() {
    const list = document.getElementById('custom-tags-list');
    list.innerHTML = '';
    settings.customTags.forEach((tag, index) => {
        const div = document.createElement('div');
        div.innerHTML = `${tag} <button type="button" onclick="removeCustomTag(${index})">Remove</button>`;
        list.appendChild(div);
    });
}

function removeCustomTag(index) {
    settings.customTags.splice(index, 1);
    renderCustomTags();
    saveToStorage();
}

document.getElementById('add-custom-tag-btn').addEventListener('click', () => {
    const newTag = document.getElementById('new-custom-tag').value.trim();
    if (newTag && !settings.customTags.includes(newTag)) {
        settings.customTags.push(newTag);
        document.getElementById('new-custom-tag').value = '';
        renderCustomTags();
        saveToStorage();
    }
});

document.getElementById('settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    settings.defaultProducers = document.getElementById('default-producers').value;
    settings.defaultWriters = document.getElementById('default-writers').value;
    settings.nicheMode = document.getElementById('niche-mode-checkbox').checked;
    saveToStorage();
    closeModal('settings-modal');
});

document.getElementById('modal-cover-upload').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) {
        const reader = new FileReader();
        reader.onload = () => {
            currentAlbum.cover = reader.result;
            document.getElementById('modal-cover-img').src = reader.result;
            saveToStorage();
        };
        reader.readAsDataURL(file);
    }
});

document.getElementById('modal-add-track-btn').addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'audio/*';
    input.multiple = true;
    let filesSelected = false;
    input.addEventListener('change', (e) => {
        filesSelected = true;
        if (e.target.files.length > 0) {
            Array.from(e.target.files).forEach(file => {
                const track = {
                    id: Date.now().toString() + Math.random(),
                    file,
                    name: file.name.replace(/\.[^/.]+$/, ''),
                    producers: settings.defaultProducers,
                    writers: settings.defaultWriters,
                    notes: '',
                    explicit: false,
                    tags: [],
                    originalName: file.name,
                    fileKey: `${currentAlbum.id}-${Date.now().toString() + Math.random()}`
                };
                storeFile(track.fileKey, file);
                currentAlbum.tracks.push(track);
            });
            renderModalTracks();
            saveToStorage();
        } else {
            promptForTrackName();
        }
    });
    input.addEventListener('cancel', () => {
        if (!filesSelected) {
            promptForTrackName();
        }
    });
    input.click();
});

function promptForTrackName() {
    const trackName = prompt('Enter track name:');
    if (trackName) {
        const track = {
            id: Date.now().toString() + Math.random(),
            name: trackName,
            producers: settings.defaultProducers,
            writers: settings.defaultWriters,
            notes: '',
            explicit: false,
            tags: [],
            originalName: null
        };
        currentAlbum.tracks.push(track);
        renderModalTracks();
        saveToStorage();
    }
}

document.getElementById('modal-download-album-btn').addEventListener('click', () => {
    const zip = new JSZip();
    const folder = zip.folder(currentAlbum.title);
    currentAlbum.tracks.forEach((track, index) => {
        if (track.file) {
            folder.file(`${index + 1}. ${track.originalName}`, track.file);
        }
    });
    if (currentAlbum.cover) {
        const coverData = currentAlbum.cover.split(',')[1];
        folder.file('cover.jpg', coverData, { base64: true });
    }
    zip.generateAsync({ type: 'blob' }).then(blob => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${currentAlbum.title}.zip`;
        a.click();
    });
});

document.getElementById('modal-delete-album-btn').addEventListener('click', deleteAlbum);

// Modal close
document.querySelectorAll('.close').forEach(close => {
    close.addEventListener('click', () => {
        const modal = close.closest('.modal');
        closeModal(modal.id);
    });
});

window.addEventListener('click', (e) => {
    if (e.target.classList.contains('modal')) {
        closeModal(e.target.id);
    }
});

function closeModal(id) {
    const modal = document.getElementById(id);
    modal.classList.remove('show');
    modal.classList.add('hidden');
    setTimeout(() => modal.classList.remove('hidden'), 300);
    if (id === 'album-modal') {
        renderAlbums(); // Update album cards
    }
}

// Close menu when clicking outside
document.addEventListener('click', (e) => {
    const menu = document.getElementById('menu');
    const hamburger = document.getElementById('hamburger-btn');
    if (!menu.contains(e.target) && !hamburger.contains(e.target) && !menu.classList.contains('hidden')) {
        closeMenu();
    }
});

document.getElementById('minimize-player-btn').addEventListener('click', () => {
    document.getElementById('audio-player').classList.toggle('minimized');
});

/*document.getElementById('shuffle-btn').addEventListener('click', () => {
    isShuffled = !isShuffled;
    document.getElementById('shuffle-btn').classList.toggle('active', isShuffled);
});

document.getElementById('repeat-btn').addEventListener('click', () => {
    if (repeatMode === 'none') repeatMode = 'track';
    else if (repeatMode === 'track') repeatMode = 'album';
    else repeatMode = 'none';
    document.getElementById('repeat-btn').textContent = `Repeat${repeatMode === "none" ? "" : ` ${repeatMode}`}`;
    document.getElementById('repeat-btn').classList.toggle('active', repeatMode !== 'none');
});*/

document.getElementById('new-album-btn').addEventListener('click', () => {
    const album = { id: Date.now().toString(), title: 'New Album', cover: '', tracks: [] };
    albums.push(album);
    saveAlbumToDb(album).then(() => {
        renderAlbums();
        saveToStorage();
        closeMenu();
    });
});

document.getElementById('help-btn').addEventListener('click', () => {
    closeMenu();
    document.getElementById('help-modal').classList.remove('hidden');
    document.getElementById('help-modal').classList.add('show');
});

document.getElementById('mass-import-btn').addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.zip';
    input.addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (file) {
            await importAudioFromZip(file);
        }
    });
    input.click();
});

async function importAudioFromZip(zipFile) {
    try {
        const zip = new JSZip();
        const loadedZip = await zip.loadAsync(zipFile);
        
        const fileMap = {};
        for (const [path, zipEntry] of Object.entries(loadedZip.files)) {
            if (!zipEntry.dir && !path.includes('cover')) {
                const fileName = path.split('/').pop();
                fileMap[fileName] = zipEntry;
            }
        }
        
        let importedCount = 0;
        for (let i = 0; i < currentAlbum.tracks.length; i++) {
            const track = currentAlbum.tracks[i];
            if (!track.file) {
                const expectedFileName = `${i + 1}. ${track.originalName}`;
                if (fileMap[expectedFileName]) {
                    const blob = await fileMap[expectedFileName].async('blob');
                    const audioFile = new File([blob], expectedFileName, { type: 'audio/mpeg' });
                    track.file = audioFile;
                    track.fileKey = track.fileKey || `${currentAlbum.id}-${track.id}`;
                    storeFile(track.fileKey, audioFile);
                    importedCount++;
                }
            }
        }
        
        renderModalTracks();
        saveToStorage();
        alert(`Successfully imported ${importedCount} audio file(s).`);
    } catch (error) {
        console.error('Error importing from ZIP:', error);
        alert('Error reading ZIP file. Please ensure it\'s a valid ZIP export.');
    }
}

document.getElementById('hamburger-btn').addEventListener('click', () => {
    const menu = document.getElementById('menu');
    menu.classList.toggle('hidden');
    menu.classList.toggle('open');
});

document.querySelector('.close-menu').addEventListener('click', closeMenu);

function closeMenu() {
    const menu = document.getElementById('menu');
    menu.classList.add('hidden');
    menu.classList.remove('open');
}

document.getElementById('settings-btn').addEventListener('click', () => {
    closeMenu();
    document.getElementById('default-producers').value = settings.defaultProducers;
    document.getElementById('default-writers').value = settings.defaultWriters;
    document.getElementById('niche-mode-checkbox').checked = settings.nicheMode || false;
    renderCustomTags();
    document.getElementById('settings-modal').classList.remove('hidden');
    document.getElementById('settings-modal').classList.add('show');
});

document.getElementById('import-btn').addEventListener('click', () => {
    closeMenu();
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (file) {
            const reader = new FileReader();
            reader.onload = () => {
                const data = JSON.parse(reader.result);
                albums = data.albums.map(album => ({
                    ...album,
                    tracks: album.tracks.map(track => {
                        let fileObj = null;
                        if (track.file) {
                            fileObj = new File([Uint8Array.from(atob(track.file), c => c.charCodeAt(0))], track.originalName);
                            track.fileKey = track.fileKey || `${album.id}-${track.id}`;
                            storeFile(track.fileKey, fileObj);
                        }
                        return {
                            ...track,
                            file: fileObj,
                            notes: track.notes || '',
                            tags: track.tags || []
                        };
                    })
                }));
                renderAlbums();
                saveToStorage();
            };
            reader.readAsText(file);
        }
    });
    input.click();
});

document.getElementById('export-btn').addEventListener('click', () => {
    closeMenu();
    const data = {
        albums: albums.map(album => ({
            ...album,
            tracks: album.tracks.map(track => ({
                ...track,
                file: track.file ? btoa(String.fromCharCode(...new Uint8Array(track.file))) : null
            }))
        }))
    };
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'albums.json';
    a.click();
});

registerMediaSessionHandlers();
renderAlbums();
startLyricsLoop();
