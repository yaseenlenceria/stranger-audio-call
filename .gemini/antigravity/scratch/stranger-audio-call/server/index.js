require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: process.env.ALLOWED_ORIGINS?.split(',') || '*',
    methods: ['GET', 'POST']
  }
});

// Serve static files
app.use(express.static(path.join(__dirname, '../public')));

// In-memory queue (will be replaced with Redis in production)
let waitingQueue = [];
const activeCalls = new Map(); // callId -> { user1, user2 }
const userSessions = new Map(); // socketId -> { userId, callId, status }

// Rate limiting (basic in-memory)
const rateLimiter = new Map(); // socketId -> { count, resetTime }

function checkRateLimit(socketId) {
  const now = Date.now();
  const limit = rateLimiter.get(socketId);
  
  if (!limit || now > limit.resetTime) {
    rateLimiter.set(socketId, { count: 1, resetTime: now + 60000 }); // 1 minute
    return true;
  }
  
  if (limit.count >= 20) { // 20 requests per minute
    return false;
  }
  
  limit.count++;
  return true;
}

io.on('connection', (socket) => {
  console.log(`[${new Date().toISOString()}] User connected: ${socket.id}`);
  
  const userId = uuidv4();
  userSessions.set(socket.id, { userId, callId: null, status: 'idle' });

  // Join matchmaking queue
  socket.on('join-queue', () => {
    if (!checkRateLimit(socket.id)) {
      socket.emit('error', { message: 'Rate limit exceeded. Please wait.' });
      return;
    }

    const session = userSessions.get(socket.id);
    if (session.status !== 'idle') {
      socket.emit('error', { message: 'Already in queue or call' });
      return;
    }

    console.log(`[${new Date().toISOString()}] User ${userId} joining queue`);
    
    // Check if someone is waiting
    if (waitingQueue.length > 0) {
      const waitingSocketId = waitingQueue.shift();
      const waitingSocket = io.sockets.sockets.get(waitingSocketId);
      
      if (waitingSocket) {
        // Create a call
        const callId = uuidv4();
        const waitingSession = userSessions.get(waitingSocketId);
        
        activeCalls.set(callId, {
          user1: waitingSocketId,
          user2: socket.id,
          startTime: Date.now()
        });
        
        session.callId = callId;
        session.status = 'in-call';
        waitingSession.callId = callId;
        waitingSession.status = 'in-call';
        
        // Notify both users
        waitingSocket.emit('match-found', {
          callId,
          peerId: socket.id,
          isInitiator: true
        });
        
        socket.emit('match-found', {
          callId,
          peerId: waitingSocketId,
          isInitiator: false
        });
        
        console.log(`[${new Date().toISOString()}] Match created: ${callId}`);
      } else {
        // Waiting user disconnected, add current user to queue
        waitingQueue.push(socket.id);
        session.status = 'waiting';
        socket.emit('queue-joined', { position: waitingQueue.length });
      }
    } else {
      // No one waiting, add to queue
      waitingQueue.push(socket.id);
      session.status = 'waiting';
      socket.emit('queue-joined', { position: waitingQueue.length });
    }
  });

  // Leave queue
  socket.on('leave-queue', () => {
    const index = waitingQueue.indexOf(socket.id);
    if (index > -1) {
      waitingQueue.splice(index, 1);
      const session = userSessions.get(socket.id);
      session.status = 'idle';
      console.log(`[${new Date().toISOString()}] User ${userId} left queue`);
    }
  });

  // WebRTC signaling
  socket.on('webrtc-offer', ({ callId, offer, peerId }) => {
    console.log(`[${new Date().toISOString()}] Forwarding offer for call ${callId}`);
    io.to(peerId).emit('webrtc-offer', { offer, peerId: socket.id });
  });

  socket.on('webrtc-answer', ({ callId, answer, peerId }) => {
    console.log(`[${new Date().toISOString()}] Forwarding answer for call ${callId}`);
    io.to(peerId).emit('webrtc-answer', { answer, peerId: socket.id });
  });

  socket.on('webrtc-ice-candidate', ({ candidate, peerId }) => {
    io.to(peerId).emit('webrtc-ice-candidate', { candidate, peerId: socket.id });
  });

  // End call
  socket.on('end-call', () => {
    handleDisconnect(socket);
  });

  // Disconnect
  socket.on('disconnect', () => {
    console.log(`[${new Date().toISOString()}] User disconnected: ${socket.id}`);
    handleDisconnect(socket);
  });

  function handleDisconnect(socket) {
    const session = userSessions.get(socket.id);
    if (!session) return;

    // Remove from queue
    const queueIndex = waitingQueue.indexOf(socket.id);
    if (queueIndex > -1) {
      waitingQueue.splice(queueIndex, 1);
    }

    // End active call
    if (session.callId) {
      const call = activeCalls.get(session.callId);
      if (call) {
        const otherSocketId = call.user1 === socket.id ? call.user2 : call.user1;
        const otherSocket = io.sockets.sockets.get(otherSocketId);
        
        if (otherSocket) {
          otherSocket.emit('call-ended', { reason: 'peer-disconnected' });
          const otherSession = userSessions.get(otherSocketId);
          if (otherSession) {
            otherSession.callId = null;
            otherSession.status = 'idle';
          }
        }
        
        activeCalls.delete(session.callId);
        console.log(`[${new Date().toISOString()}] Call ended: ${session.callId}`);
      }
    }

    userSessions.delete(socket.id);
    rateLimiter.delete(socket.id);
  }
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    stats: {
      connectedUsers: userSessions.size,
      waitingInQueue: waitingQueue.length,
      activeCalls: activeCalls.size
    }
  });
});

// Get ICE servers configuration
app.get('/api/ice-servers', (req, res) => {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ];

  // Add TURN server if configured
  if (process.env.TURN_SERVER_URL && process.env.TURN_USERNAME) {
    iceServers.push({
      urls: process.env.TURN_SERVER_URL,
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_PASSWORD
    });
  }

  res.json({ iceServers });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`🚀 Stranger Audio Call Server Running`);
  console.log(`${'='.repeat(60)}`);
  console.log(`📍 Local:            http://localhost:${PORT}`);
  console.log(`🏥 Health Check:     http://localhost:${PORT}/health`);
  console.log(`🧊 ICE Servers:      http://localhost:${PORT}/api/ice-servers`);
  console.log(`⏰ Started:          ${new Date().toISOString()}`);
  console.log(`${'='.repeat(60)}\n`);
});
