const WebSocket = require("ws")
const PORT = process.env.PORT || 10000

// ─────────────────────────────────────────────────────────────────────────────
// ROLLBACK RELAY SERVER
// The game runs the SAME simulation on both players' machines (rollback netcode), so this server does not
// simulate anything. It handles rooms / lobby / spectators and forwards each player's per-frame input to the
// other player (and to spectators) as fast as it can. Nothing here waits for a tick, so added latency is just the
// network path.
//
// Wire messages (all JSON):
//   client -> server  { type:"in",  f, v, s, a }   input for sim frame f; v = held(8 bits) | taps(8 bits) << 8,
//                                                  s = sender's current frame, a = sender's measured frame advantage
//   client -> server  { type:"bin", f, v, s, a }   BOT ROOM ONLY: the bot's input (computed by the human's client);
//                                                  echoed straight back to that client as the bot's "in" (p = 1)
//   client -> server  { type:"createRoom", private, direct }   private = unlisted (join by code); direct (private rooms only) =
//                                                  the creator allows a peer-to-peer WebRTC connection (players see each other's IP)
//   client -> server  { type:"peekRoom", code }    ask a room's terms before joining -> { type:"roomInfo", code, direct, ... }
//   client <-> server { type:"rtc", d }            WebRTC signaling (offer/answer/ICE), forwarded to the other player of a DIRECT room only
//   client -> server  { type:"sum", f, h }         state checksum of frame f (peers compare to detect desyncs)
//   client -> server  { type:"matchOver" }         the local sim reached game over (room closes shortly after)
//   server -> client  same "in"/"sum" (+ p = sender's player index, used by spectators)
//   server -> spectator { type:"specInit", chars, colors, hist }  full input history so a late joiner can fast-forward
// ─────────────────────────────────────────────────────────────────────────────

// perMessageDeflate off: messages are ~40 bytes, compression only adds latency.
const wss = new WebSocket.Server({ port: PORT, perMessageDeflate: false, maxPayload: 8192 })

const PING_INTERVAL_MS = 20000      // keepalive + dead-peer detection
const MAX_HIST_FRAMES  = 60 * 60 * 20   // 20 minutes of input history per player, then older joins are refused catch-up
const CHAR_NAMES = ["speedster", "mage", "ninja"]

function generateRoomCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    let code = ""
    for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)]
    return code
}

// Per-connection throttle (max events per 10 s window under a key). Private rooms are guarded only by a short code, so
// looking codes up (peekRoom / joinRoom) is throttled to make guessing them impractical.
function tooFast(socket, key, max) {
    const now = Date.now(), w = socket["_w_" + key]
    if (!w || now - w.t > 10000) { socket["_w_" + key] = { t: now, n: 1 }; return false }
    return ++w.n > max
}

function sendToSocket(socket, obj) {
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(obj))
}
function sendRaw(socket, str) {
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(str)
}

const rooms = new Map()

function roomList() {
    return [...rooms.values()].filter(r => r.public).map(r => ({
        code: r.code, players: r.players.length + (r.bot ? 1 : 0), spectators: r.spectators.length, inGame: r.inGame, bot: !!r.bot, direct: !!r.direct
    }))
}

function broadcastLobby() {
    const pkt = JSON.stringify({ type: "roomList", rooms: roomList() })
    wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN && c._inLobby) c.send(pkt) })
}

function startRoomSession(room) {
    room.inGame = true
    // bot room: the human is always player 0, the bot player 1 (its brain runs in the human's client, see "bin" below)
    const seats = room.bot ? [room.players[0], room.botSeat] : room.players
    room.chars  = seats.map(p => CHAR_NAMES[p.charIdx] || "speedster")
    room.colors = seats.map(p => p.colorIdx | 0)
    room.hist   = [[], []]
    room.overTimer = null
    console.log(`Room ${room.code} started: ${room.chars.join(" vs ")}`)
}

function closeRoom(code) {
    const room = rooms.get(code)
    if (!room) return
    if (room.overTimer) { clearTimeout(room.overTimer); room.overTimer = null }
    room.players.forEach(p => { if (p.socket) sendToSocket(p.socket, { type: "roomClosed" }) })
    room.spectators.forEach(s => sendToSocket(s, { type: "roomClosed" }))
    rooms.delete(code)
    if (room.bot) createBotRoom()          // the bot always has a room waiting for the next player
    broadcastLobby()
    console.log(`Room ${code} closed`)
}

// ─── Bot room ────────────────────────────────────────────────────────────────
// One permanent room where a CPU waits for a player, so online mode can be tested alone. The server does not simulate the
// game, so the bot's brain runs in the human's client (the same AI as singleplayer). The client sends the bot's per-frame
// input here as {type:"bin"}; it is echoed straight back as that player's "in", so it travels a real network round trip,
// exactly like an opponent's input would (rollback, input delay and time sync behave as in a real match).
const BOT_ROOM_CODE = "BOT1"   // 'O' is not in the room-code alphabet, so it can never collide with a normal room
function createBotRoom() {
    if (rooms.has(BOT_ROOM_CODE)) return
    rooms.set(BOT_ROOM_CODE, {
        code: BOT_ROOM_CODE, public: true, bot: true,
        players: [], botSeat: { charIdx: Math.floor(Math.random() * CHAR_NAMES.length), colorIdx: 1, ready: true },
        spectators: [], inGame: false, chars: null, colors: null, hist: [[], []], overTimer: null
    })
    console.log("Bot room " + BOT_ROOM_CODE + " ready")
}

wss.on("connection", socket => {
    console.log("Client connected")
    if (socket._socket && socket._socket.setNoDelay) socket._socket.setNoDelay(true)   // never let Nagle hold a packet back
    socket._alive     = true
    socket.on("pong", () => { socket._alive = true })
    socket._inLobby   = false
    socket._roomCode  = null
    socket._playerIdx = -1
    socket._spectator = false

    socket.on("message", rawMsg => {
        let data
        try { data = JSON.parse(rawMsg) } catch (e) { return }
        if (!data || typeof data !== "object") return
        handleClientMessage(socket, data, rawMsg)
    })
    socket.on("close", () => handleDisconnect(socket))
})

function handleClientMessage(socket, data, rawMsg) {
    switch (data.type) {

    case "in": {
        const room = rooms.get(socket._roomCode)
        if (!room || !room.inGame || socket._spectator) break
        const idx = socket._playerIdx
        if (idx < 0 || idx > 1) break
        const f = data.f, v = data.v
        if (!Number.isInteger(f) || f < 0 || !Number.isInteger(v) || v < 0 || v > 65535) break
        const h = room.hist[idx]
        if (f === h.length && h.length < MAX_HIST_FRAMES) h.push(v)
        const out = '{"type":"in","f":' + f + ',"v":' + v + ',"s":' + ((data.s | 0)) + ',"a":' + (+data.a || 0) + ',"p":' + idx + '}'
        const other = room.players[1 - idx]
        if (other) sendRaw(other.socket, out)
        for (const s of room.spectators) sendRaw(s, out)
        break
    }

    // ── Look up a room's terms before joining (lets a joiner see that a room is DIRECT and confirm) ──
    case "peekRoom": {
        if (tooFast(socket, "lookup", 12)) { sendToSocket(socket, { type: "roomInfo", error: "Too many attempts - wait a few seconds." }); break }
        const room = typeof data.code === "string" ? rooms.get(data.code.toUpperCase()) : null
        if (!room) { sendToSocket(socket, { type: "roomInfo", error: "Room not found." }); break }
        if (room.inGame) { sendToSocket(socket, { type: "roomInfo", error: "Game already in progress." }); break }
        if (room.players.length >= (room.bot ? 1 : 2)) { sendToSocket(socket, { type: "roomInfo", error: "Room is full." }); break }
        sendToSocket(socket, { type: "roomInfo", code: room.code, direct: !!room.direct, private: !!room.private })
        break
    }

    // ── WebRTC signaling: only between the two players of a DIRECT room, size-checked and rate-limited ──
    case "rtc": {
        const room = rooms.get(socket._roomCode)
        if (!room || !room.direct || socket._spectator || room.bot) break
        const now = Date.now()
        if (!socket._rtcWin || now - socket._rtcWin > 10000) { socket._rtcWin = now; socket._rtcN = 0 }
        if (++socket._rtcN > 60) break                                   // 60 signaling messages per 10 s is far more than a handshake needs
        const d = data.d
        if (!d || typeof d !== "object" || !["offer", "answer", "ice"].includes(d.k)) break
        if (d.k === "ice") { if (!d.c || typeof d.c !== "object" || typeof d.c.candidate !== "string" || d.c.candidate.length > 400) break }
        else if (typeof d.sdp !== "string" || d.sdp.length > 6000) break
        const other = room.players[1 - socket._playerIdx]
        if (other) sendToSocket(other.socket, { type: "rtc", d })
        break
    }

    // ── Bot room: the human's client computed the bot's input; send it back as the bot's ("in", p = 1) ──
    case "bin": {
        const room = rooms.get(socket._roomCode)
        if (!room || !room.bot || !room.inGame || socket._spectator || socket._playerIdx !== 0) break
        const f = data.f, v = data.v
        if (!Number.isInteger(f) || f < 0 || !Number.isInteger(v) || v < 0 || v > 65535) break
        const h = room.hist[1]
        if (f === h.length && h.length < MAX_HIST_FRAMES) h.push(v)
        const out = '{"type":"in","f":' + f + ',"v":' + v + ',"s":' + ((data.s | 0)) + ',"a":' + (+data.a || 0) + ',"p":1}'
        sendRaw(socket, out)
        for (const sp of room.spectators) sendRaw(sp, out)
        break
    }

    case "sum": {
        const room = rooms.get(socket._roomCode)
        if (!room || !room.inGame || socket._spectator) break
        const idx = socket._playerIdx
        const other = room.players[1 - idx]
        if (other && Number.isInteger(data.f) && Number.isInteger(data.h))
            sendRaw(other.socket, '{"type":"sum","f":' + data.f + ',"h":' + data.h + '}')
        break
    }

    case "matchOver": {
        const room = rooms.get(socket._roomCode)
        if (!room || !room.inGame || socket._spectator || room.overTimer) break
        room.overTimer = setTimeout(() => { room.inGame = false; closeRoom(room.code) }, 5000)
        break
    }

    case "ping": {
        sendRaw(socket, '{"type":"pong","t":' + (+data.t || 0) + '}')
        break
    }

    case "listRooms": {
        socket._inLobby = true
        sendToSocket(socket, { type: "roomList", rooms: roomList() })
        break
    }

    case "createRoom": {
        let code = generateRoomCode()
        while (rooms.has(code)) code = generateRoomCode()
        const isPrivate = data.private === true
        const room = {
            code, public: !isPrivate, private: isPrivate,
            direct: isPrivate && data.direct === true,          // direct (peer-to-peer) is only ever offered in private rooms
            players:    [{ socket, charIdx: 0, colorIdx: 0, ready: false }],
            spectators: [],
            inGame: false, chars: null, colors: null, hist: [[], []], overTimer: null
        }
        rooms.set(code, room)
        socket._inLobby   = false
        socket._roomCode  = code
        socket._playerIdx = 0
        sendToSocket(socket, { type: "roomCreated", code, private: room.private, direct: room.direct })
        sendToSocket(socket, { type: "roomJoined",  playerIdx: 0, code, private: room.private, direct: room.direct })
        broadcastLobby()
        console.log(`Room ${code} created`)
        break
    }

    case "joinRoom": {
        if (tooFast(socket, "lookup", 12)) { sendToSocket(socket, { type: "roomError", message: "Too many attempts - wait a few seconds." }); break }
        const room = rooms.get(data.code)
        if (!room) { sendToSocket(socket, { type: "roomError", message: "Room not found." }); break }
        if (room.players.length >= (room.bot ? 1 : 2)) { sendToSocket(socket, { type: "roomError", message: "Room is full." }); break }
        if (room.inGame) { sendToSocket(socket, { type: "roomError", message: "Game already in progress." }); break }
        room.botSeat && (room.botSeat.charIdx = Math.floor(Math.random() * CHAR_NAMES.length))   // a fresh random opponent each time
        room.players.push({ socket, charIdx: room.bot ? 0 : 2, colorIdx: room.bot ? 0 : 1, ready: false })
        socket._inLobby   = false
        socket._roomCode  = data.code
        socket._playerIdx = 1
        socket._playerIdx = room.bot ? 0 : 1
        sendToSocket(socket, { type: "roomJoined", playerIdx: socket._playerIdx, bot: !!room.bot, code: room.code, private: !!room.private, direct: !!room.direct })
        if (room.bot) sendToSocket(socket, { type: "opponentCharReady", charIdx: room.botSeat.charIdx, colorIdx: room.botSeat.colorIdx, ready: true })
        if (!room.bot && room.players.length === 2) sendToSocket(room.players[0].socket, { type: "opponentJoined" })   // creator: "someone is here"
        if (room.direct && room.players.length === 2) {       // both are here: the creator offers, the joiner answers
            sendToSocket(room.players[0].socket, { type: "rtcStart", role: "offer" })
            sendToSocket(room.players[1].socket, { type: "rtcStart", role: "answer" })
        }
        broadcastLobby()
        console.log(`Player joined room ${data.code}`)
        break
    }

    case "spectateRoom": {
        const room = rooms.get(data.code)
        if (!room) { sendToSocket(socket, { type: "roomError", message: "Room not found." }); break }
        if (room.spectators.length >= 4) { sendToSocket(socket, { type: "roomError", message: "Spectator seats full." }); break }
        room.spectators.push(socket)
        socket._inLobby   = false
        socket._roomCode  = data.code
        socket._spectator = true
        sendToSocket(socket, { type: "spectateJoined", code: data.code })
        if (room.inGame) sendToSocket(socket, { type: "specInit", chars: room.chars, colors: room.colors, hist: room.hist })
        console.log(`Spectator joined room ${data.code}`)
        break
    }

    case "closeRoom": {
        if (socket._roomCode) closeRoom(socket._roomCode)
        break
    }

    case "csReady": {
        const room = rooms.get(socket._roomCode)
        if (!room) break
        const idx = socket._playerIdx
        if (idx < 0 || idx > 1) break
        room.players[idx].charIdx  = data.charIdx  ?? room.players[idx].charIdx
        room.players[idx].colorIdx = data.colorIdx ?? room.players[idx].colorIdx
        room.players[idx].ready    = !!data.ready

        const other = room.players[1 - idx]
        if (other && other.socket) {
            sendToSocket(other.socket, {
                type:     "opponentCharReady",
                charIdx:  room.players[idx].charIdx,
                colorIdx: room.players[idx].colorIdx,
                ready:    room.players[idx].ready
            })
        }
        const everyoneReady = room.bot ? (room.players.length === 1 && room.players[0].ready)
                                       : (room.players.length === 2 && room.players[0].ready && room.players[1].ready)
        if (everyoneReady && !room.inGame) {
            startRoomSession(room)
        }
        break
    }

    case "netopt": break

    default: break
    }
}

function handleDisconnect(socket) {
    const code = socket._roomCode
    if (!code) { broadcastLobby(); return }
    const room = rooms.get(code)
    if (!room) return
    if (socket._spectator) {
        room.spectators = room.spectators.filter(s => s !== socket)
    } else {
        closeRoom(code)
    }
    broadcastLobby()
}

const pingTimer = setInterval(() => {
    wss.clients.forEach(c => {
        if (c._alive === false) { c.terminate(); return }
        c._alive = false
        try { c.ping() } catch (e) {}
    })
}, PING_INTERVAL_MS)
if (pingTimer.unref) pingTimer.unref()

createBotRoom()
console.log(`Rollback relay server running on port ${PORT}`)
