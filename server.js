require('dotenv').config();

const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const http = require('http');
const socketIo = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

// Middleware
app.use(cors());
app.use(express.json());

// MongoDB Connection
const MONGODB_URI = process.env.MONGODB_URI || 'your_mongodb_connection_string_here';

mongoose.connect(MONGODB_URI, {
  useNewUrlParser: true,
  useUnifiedTopology: true,
})
.then(() => console.log('✅ MongoDB Connected'))
.catch(err => console.error('❌ MongoDB Connection Error:', err));

// Mongoose Schemas
const locationSchema = new mongoose.Schema({
  trackId: { type: String, required: true, unique: true, index: true },
  lat: { type: Number, required: true },
  lng: { type: Number, required: true },
  speed: { type: Number, default: 0 },
  accuracy: { type: Number, default: 0 },
  timestamp: { type: Date, default: Date.now },
  isActive: { type: Boolean, default: true }
});

const pathHistorySchema = new mongoose.Schema({
  trackId: { type: String, required: true, index: true },
  points: [{
    lat: Number,
    lng: Number,
    timestamp: Date
  }],
  lastUpdated: { type: Date, default: Date.now }
});

// Automatically remove old path points (older than 24 hours)
pathHistorySchema.pre('save', function(next) {
  const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  this.points = this.points.filter(point => point.timestamp > twentyFourHoursAgo);
  next();
});

const Location = mongoose.model('Location', locationSchema);
const PathHistory = mongoose.model('PathHistory', pathHistorySchema);

// REST API Routes

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'OK', timestamp: new Date() });
});

// Generate new Track ID
app.post('/api/track/generate', async (req, res) => {
  try {
    let trackId;
    let exists = true;
    
    // Generate unique track ID
    while (exists) {
      trackId = 'TRK-' + Math.random().toString(36).substr(2, 9).toUpperCase();
      exists = await Location.findOne({ trackId });
    }
    
    res.json({ trackId });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update location
app.post('/api/location/update', async (req, res) => {
  try {
    const { trackId, lat, lng, speed, accuracy } = req.body;
    
    if (!trackId || lat === undefined || lng === undefined) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    
    // Update or create location
    const location = await Location.findOneAndUpdate(
      { trackId },
      {
        lat,
        lng,
        speed: speed || 0,
        accuracy: accuracy || 0,
        timestamp: new Date(),
        isActive: true
      },
      { upsert: true, new: true }
    );
    
    // Update path history
    await PathHistory.findOneAndUpdate(
      { trackId },
      {
        $push: {
          points: {
            $each: [{ lat, lng, timestamp: new Date() }],
            $slice: -1000 // Keep only last 1000 points
          }
        },
        lastUpdated: new Date()
      },
      { upsert: true, new: true }
    );
    
    // Emit real-time update via Socket.IO
    io.emit(`location:${trackId}`, {
      trackId,
      lat,
      lng,
      speed: speed || 0,
      accuracy: accuracy || 0,
      timestamp: new Date()
    });
    
    res.json({ success: true, location });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get location by Track ID
app.get('/api/location/:trackId', async (req, res) => {
  try {
    const { trackId } = req.params;
    
    const location = await Location.findOne({ trackId });
    
    if (!location) {
      return res.status(404).json({ error: 'Track ID not found' });
    }
    
    // Check if location is recent (within last 30 seconds)
    const thirtySecondsAgo = new Date(Date.now() - 30000);
    const isRecent = location.timestamp > thirtySecondsAgo;
    
    res.json({
      ...location.toObject(),
      isRecent
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get path history
app.get('/api/path/:trackId', async (req, res) => {
  try {
    const { trackId } = req.params;
    const { hours = 2 } = req.query;
    
    const pathHistory = await PathHistory.findOne({ trackId });
    
    if (!pathHistory) {
      return res.json({ points: [] });
    }
    
    // Filter points by time range
    const timeAgo = new Date(Date.now() - hours * 60 * 60 * 1000);
    const recentPoints = pathHistory.points.filter(point => point.timestamp > timeAgo);
    
    res.json({ points: recentPoints });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Mark user as inactive
app.post('/api/location/deactivate/:trackId', async (req, res) => {
  try {
    const { trackId } = req.params;
    
    await Location.findOneAndUpdate(
      { trackId },
      { isActive: false }
    );
    
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Clean up old inactive locations (run periodically)
app.post('/api/cleanup', async (req, res) => {
  try {
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    
    // Delete locations that haven't been updated in 24 hours
    const deletedLocations = await Location.deleteMany({
      timestamp: { $lt: twentyFourHoursAgo }
    });
    
    // Delete path histories that haven't been updated in 24 hours
    const deletedPaths = await PathHistory.deleteMany({
      lastUpdated: { $lt: twentyFourHoursAgo }
    });
    
    res.json({
      success: true,
      deletedLocations: deletedLocations.deletedCount,
      deletedPaths: deletedPaths.deletedCount
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Socket.IO for real-time updates
io.on('connection', (socket) => {
  console.log('👤 New client connected:', socket.id);
  
  // Subscribe to track a specific user
  socket.on('track:subscribe', (trackId) => {
    console.log(`📍 Client ${socket.id} subscribed to track ${trackId}`);
    socket.join(`track:${trackId}`);
  });
  
  // Unsubscribe from tracking
  socket.on('track:unsubscribe', (trackId) => {
    console.log(`📍 Client ${socket.id} unsubscribed from track ${trackId}`);
    socket.leave(`track:${trackId}`);
  });
  
  // Real-time location update
  socket.on('location:update', async (data) => {
    try {
      const { trackId, lat, lng, speed, accuracy } = data;
      
      // Update database
      await Location.findOneAndUpdate(
        { trackId },
        {
          lat,
          lng,
          speed: speed || 0,
          accuracy: accuracy || 0,
          timestamp: new Date(),
          isActive: true
        },
        { upsert: true }
      );
      
      // Update path history
      await PathHistory.findOneAndUpdate(
        { trackId },
        {
          $push: {
            points: {
              $each: [{ lat, lng, timestamp: new Date() }],
              $slice: -1000
            }
          },
          lastUpdated: new Date()
        },
        { upsert: true }
      );
      
      // Broadcast to subscribers
      io.to(`track:${trackId}`).emit('location:updated', {
        trackId,
        lat,
        lng,
        speed: speed || 0,
        accuracy: accuracy || 0,
        timestamp: new Date()
      });
    } catch (error) {
      console.error('Error updating location:', error);
      socket.emit('error', { message: error.message });
    }
  });
  
  socket.on('disconnect', () => {
    console.log('👤 Client disconnected:', socket.id);
  });
});

// Automatic cleanup job (runs every hour)
setInterval(async () => {
  try {
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    
    const deletedLocations = await Location.deleteMany({
      timestamp: { $lt: twentyFourHoursAgo }
    });
    
    const deletedPaths = await PathHistory.deleteMany({
      lastUpdated: { $lt: twentyFourHoursAgo }
    });
    
    if (deletedLocations.deletedCount > 0 || deletedPaths.deletedCount > 0) {
      console.log(`🧹 Cleanup: Deleted ${deletedLocations.deletedCount} locations and ${deletedPaths.deletedCount} path histories`);
    }
  } catch (error) {
    console.error('Cleanup error:', error);
  }
}, 60 * 60 * 1000); // Run every hour

// Start server
const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`📡 Socket.IO ready for real-time connections`);
});