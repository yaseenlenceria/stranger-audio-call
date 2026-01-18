// WebRTC Stranger Audio Call - Client Application
class StrangerCall {
    constructor() {
        this.socket = null;
        this.peerConnection = null;
        this.localStream = null;
        this.callId = null;
        this.peerId = null;
        this.callStartTime = null;
        this.callTimerInterval = null;
        this.isMuted = false;
        this.iceServers = [];

        this.init();
    }

    async init() {
        await this.loadIceServers();
        this.connectSocket();
        this.setupEventListeners();
        this.updateStats();
    }

    async loadIceServers() {
        try {
            const serverUrl = import.meta.env.VITE_SOCKET_SERVER_URL || window.location.hostname === 'localhost'
                ? 'http://localhost:3000'
                : window.location.origin;
            const response = await fetch(`${serverUrl}/api/ice-servers`);
            const data = await response.json();
            this.iceServers = data.iceServers;
            console.log('ICE servers loaded:', this.iceServers);
        } catch (error) {
            console.error('Failed to load ICE servers:', error);
            // Fallback to public STUN servers
            this.iceServers = [
                { urls: 'stun:stun.l.google.com:19302' },
                { urls: 'stun:stun1.l.google.com:19302' }
            ];
        }
    }

    connectSocket() {
        // Connect to Socket.IO server - use environment variable or fallback to current origin
        const serverUrl = import.meta.env.VITE_SOCKET_SERVER_URL || window.location.hostname === 'localhost'
            ? 'http://localhost:3000'
            : window.location.origin;
        this.socket = io(serverUrl, {
            transports: ['websocket', 'polling'],
            reconnection: true,
            reconnectionAttempts: 5,
            reconnectionDelay: 1000
        });

        this.socket.on('connect', () => {
            console.log('Connected to signaling server');
        });

        this.socket.on('queue-joined', ({ position }) => {
            console.log('Joined queue at position:', position);
            this.showState('searching');
        });

        this.socket.on('match-found', async ({ callId, peerId, isInitiator }) => {
            console.log('Match found!', { callId, peerId, isInitiator });
            this.callId = callId;
            this.peerId = peerId;

            await this.setupWebRTC(isInitiator);
        });

        this.socket.on('webrtc-offer', async ({ offer, peerId }) => {
            console.log('Received offer from:', peerId);
            await this.handleOffer(offer, peerId);
        });

        this.socket.on('webrtc-answer', async ({ answer, peerId }) => {
            console.log('Received answer from:', peerId);
            await this.handleAnswer(answer);
        });

        this.socket.on('webrtc-ice-candidate', async ({ candidate, peerId }) => {
            if (this.peerConnection && candidate) {
                try {
                    await this.peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
                    console.log('Added ICE candidate');
                } catch (error) {
                    console.error('Error adding ICE candidate:', error);
                }
            }
        });

        this.socket.on('call-ended', ({ reason }) => {
            console.log('Call ended:', reason);
            this.endCall();
            this.showError('Call ended', 'The other person disconnected');
        });

        this.socket.on('error', ({ message }) => {
            console.error('Server error:', message);
            this.showError('Error', message);
        });

        this.socket.on('disconnect', () => {
            console.log('Disconnected from server');
            if (this.callId) {
                this.endCall();
                this.showError('Disconnected', 'Lost connection to server');
            }
        });
    }

    async setupWebRTC(isInitiator) {
        try {
            // Get user media
            this.localStream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                    sampleRate: 48000
                }
            });

            console.log('Got local audio stream');

            // Create peer connection
            this.peerConnection = new RTCPeerConnection({
                iceServers: this.iceServers
            });

            // Add local stream tracks
            this.localStream.getTracks().forEach(track => {
                this.peerConnection.addTrack(track, this.localStream);
            });

            // Handle remote stream
            this.peerConnection.ontrack = (event) => {
                console.log('Received remote track');
                const remoteAudio = document.getElementById('remoteAudio');
                remoteAudio.srcObject = event.streams[0];
                this.showState('connected');
                this.startCallTimer();
            };

            // Handle ICE candidates
            this.peerConnection.onicecandidate = (event) => {
                if (event.candidate) {
                    this.socket.emit('webrtc-ice-candidate', {
                        candidate: event.candidate,
                        peerId: this.peerId
                    });
                }
            };

            // Handle connection state changes
            this.peerConnection.onconnectionstatechange = () => {
                console.log('Connection state:', this.peerConnection.connectionState);

                if (this.peerConnection.connectionState === 'disconnected') {
                    setTimeout(() => {
                        if (this.peerConnection?.connectionState === 'disconnected') {
                            this.handleReconnection();
                        }
                    }, 3000);
                }

                if (this.peerConnection.connectionState === 'failed') {
                    this.endCall();
                    this.showError('Connection Failed', 'Unable to establish connection');
                }
            };

            // Monitor connection quality
            this.monitorConnectionQuality();

            // If initiator, create offer
            if (isInitiator) {
                const offer = await this.peerConnection.createOffer();
                await this.peerConnection.setLocalDescription(offer);

                this.socket.emit('webrtc-offer', {
                    callId: this.callId,
                    offer: offer,
                    peerId: this.peerId
                });

                console.log('Sent offer');
            }

        } catch (error) {
            console.error('Error setting up WebRTC:', error);
            this.showError('Microphone Access Denied', 'Please allow microphone access to use this app');
        }
    }

    async handleOffer(offer, peerId) {
        if (!this.peerConnection) {
            console.error('No peer connection when receiving offer');
            return;
        }

        try {
            await this.peerConnection.setRemoteDescription(new RTCSessionDescription(offer));
            const answer = await this.peerConnection.createAnswer();
            await this.peerConnection.setLocalDescription(answer);

            this.socket.emit('webrtc-answer', {
                callId: this.callId,
                answer: answer,
                peerId: peerId
            });

            console.log('Sent answer');
        } catch (error) {
            console.error('Error handling offer:', error);
        }
    }

    async handleAnswer(answer) {
        if (!this.peerConnection) {
            console.error('No peer connection when receiving answer');
            return;
        }

        try {
            await this.peerConnection.setRemoteDescription(new RTCSessionDescription(answer));
            console.log('Set remote description');
        } catch (error) {
            console.error('Error handling answer:', error);
        }
    }

    async handleReconnection() {
        console.log('Attempting to reconnect...');
        // In production, implement ICE restart
        // For now, just end the call
        this.endCall();
        this.showError('Connection Lost', 'The connection was interrupted');
    }

    monitorConnectionQuality() {
        if (!this.peerConnection) return;

        setInterval(async () => {
            if (!this.peerConnection) return;

            const stats = await this.peerConnection.getStats();
            let packetLoss = 0;
            let jitter = 0;

            stats.forEach(report => {
                if (report.type === 'inbound-rtp' && report.kind === 'audio') {
                    if (report.packetsReceived > 0) {
                        packetLoss = (report.packetsLost / report.packetsReceived) * 100;
                    }
                    jitter = report.jitter || 0;
                }
            });

            // Update quality indicator
            const qualityText = document.getElementById('qualityText');
            const qualityDot = document.querySelector('.quality-dot');

            if (packetLoss > 5 || jitter > 0.1) {
                qualityText.textContent = 'Poor';
                qualityDot.style.background = 'var(--danger)';
            } else if (packetLoss > 2 || jitter > 0.05) {
                qualityText.textContent = 'Fair';
                qualityDot.style.background = 'var(--warning)';
            } else {
                qualityText.textContent = 'Good';
                qualityDot.style.background = 'var(--success)';
            }
        }, 2000);
    }

    startCallTimer() {
        this.callStartTime = Date.now();
        this.callTimerInterval = setInterval(() => {
            const elapsed = Math.floor((Date.now() - this.callStartTime) / 1000);
            const minutes = Math.floor(elapsed / 60).toString().padStart(2, '0');
            const seconds = (elapsed % 60).toString().padStart(2, '0');
            document.getElementById('callTimer').textContent = `${minutes}:${seconds}`;
        }, 1000);
    }

    stopCallTimer() {
        if (this.callTimerInterval) {
            clearInterval(this.callTimerInterval);
            this.callTimerInterval = null;
        }
    }

    toggleMute() {
        if (!this.localStream) return;

        this.isMuted = !this.isMuted;
        this.localStream.getAudioTracks().forEach(track => {
            track.enabled = !this.isMuted;
        });

        const muteBtn = document.getElementById('muteBtn');
        if (this.isMuted) {
            muteBtn.classList.add('muted');
        } else {
            muteBtn.classList.remove('muted');
        }
    }

    endCall() {
        console.log('Ending call...');

        // Stop call timer
        this.stopCallTimer();

        // Close peer connection
        if (this.peerConnection) {
            this.peerConnection.close();
            this.peerConnection = null;
        }

        // Stop local stream
        if (this.localStream) {
            this.localStream.getTracks().forEach(track => track.stop());
            this.localStream = null;
        }

        // Clear remote audio
        const remoteAudio = document.getElementById('remoteAudio');
        remoteAudio.srcObject = null;

        // Notify server
        if (this.callId) {
            this.socket.emit('end-call');
        }

        // Reset state
        this.callId = null;
        this.peerId = null;
        this.isMuted = false;
    }

    startSearch() {
        console.log('Starting search...');
        this.socket.emit('join-queue');
    }

    cancelSearch() {
        console.log('Cancelling search...');
        this.socket.emit('leave-queue');
        this.showState('idle');
    }

    nextPerson() {
        this.endCall();
        this.startSearch();
    }

    async updateStats() {
        try {
            const serverUrl = import.meta.env.VITE_SOCKET_SERVER_URL || window.location.hostname === 'localhost'
                ? 'http://localhost:3000'
                : window.location.origin;
            const response = await fetch(`${serverUrl}/health`);
            const data = await response.json();

            document.getElementById('onlineUsers').textContent = data.stats.connectedUsers;
            document.getElementById('activeCalls').textContent = data.stats.activeCalls;
        } catch (error) {
            console.error('Failed to update stats:', error);
        }

        // Update every 5 seconds
        setTimeout(() => this.updateStats(), 5000);
    }

    showState(state) {
        const states = ['idle', 'searching', 'connected', 'error'];
        states.forEach(s => {
            const element = document.getElementById(`${s}State`);
            if (s === state) {
                element.classList.add('active');
            } else {
                element.classList.remove('active');
            }
        });
    }

    showError(title, message) {
        document.getElementById('errorState').querySelector('h2').textContent = title;
        document.getElementById('errorMessage').textContent = message;
        this.showState('error');
    }

    setupEventListeners() {
        document.getElementById('startBtn').addEventListener('click', () => {
            this.startSearch();
        });

        document.getElementById('cancelSearchBtn').addEventListener('click', () => {
            this.cancelSearch();
        });

        document.getElementById('muteBtn').addEventListener('click', () => {
            this.toggleMute();
        });

        document.getElementById('endCallBtn').addEventListener('click', () => {
            this.endCall();
            this.showState('idle');
        });

        document.getElementById('nextBtn').addEventListener('click', () => {
            this.nextPerson();
        });

        document.getElementById('retryBtn').addEventListener('click', () => {
            this.showState('idle');
        });
    }
}

// Initialize app when DOM is ready
document.addEventListener('DOMContentLoaded', () => {
    new StrangerCall();
});
