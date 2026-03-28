import React, { useState, useRef, useEffect, useCallback } from 'react';
import { ShotType, Shot } from '../types';
import { db, auth, handleFirestoreError, OperationType } from '../firebase';
import { collection, addDoc, doc, updateDoc, setDoc, Timestamp } from 'firebase/firestore';
import { 
  X, 
  Camera, 
  Check, 
  XCircle, 
  RefreshCcw, 
  Target,
  Zap,
  Info,
  Scan,
  Crosshair
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import * as tf from '@tensorflow/tfjs';
import * as cocoSsd from '@tensorflow-models/coco-ssd';

interface CameraViewProps {
  type: ShotType;
  onClose: () => void;
}

interface HoopZone {
  x: number;
  y: number;
  width: number;
  height: number;
}

export default function CameraView({ type, onClose }: CameraViewProps) {
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [shots, setShots] = useState<Shot[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [lastShotResult, setLastShotResult] = useState<'made' | 'missed' | null>(null);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [isModelLoading, setIsModelLoading] = useState(true);
  const [hoopZone, setHoopZone] = useState<HoopZone | null>(null);
  const [isCalibrating, setIsCalibrating] = useState(true);
  
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const modelRef = useRef<cocoSsd.ObjectDetection | null>(null);
  const lastBallPos = useRef<{ x: number, y: number, time: number } | null>(null);
  const isProcessing = useRef(false);
  const user = auth.currentUser;

  // Initialize Session
  useEffect(() => {
    const initSession = async () => {
      if (!user) return;
      try {
        const newSessionId = Math.random().toString(36).substr(2, 9);
        await setDoc(doc(db, 'sessions', newSessionId), {
          id: newSessionId,
          userId: user.uid,
          type,
          totalShots: 0,
          madeShots: 0,
          accuracy: 0,
          timestamp: new Date().toISOString(),
        });
        setSessionId(newSessionId);
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, 'sessions');
      }
    };
    initSession();
  }, [user, type]);

  // Load Model
  useEffect(() => {
    const loadModel = async () => {
      try {
        await tf.ready();
        const model = await cocoSsd.load();
        modelRef.current = model;
        setIsModelLoading(false);
      } catch (error) {
        console.error('Model loading error:', error);
        setIsModelLoading(false);
      }
    };
    loadModel();
  }, []);

  // Start Camera
  useEffect(() => {
    const startCamera = async () => {
      try {
        setCameraError(null);
        const s = await navigator.mediaDevices.getUserMedia({ 
          video: { 
            facingMode: 'environment',
            width: { ideal: 1280 },
            height: { ideal: 720 }
          }, 
          audio: false 
        });
        setStream(s);
        if (videoRef.current) {
          videoRef.current.srcObject = s;
        }
      } catch (error: any) {
        console.error('Camera error:', error);
        if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError' || error.message?.includes('Permission dismissed')) {
          setCameraError('Camera access denied. Please enable camera permissions in your browser settings.');
        } else {
          setCameraError('Unable to access camera. Please ensure no other app is using it.');
        }
      }
    };
    startCamera();
    return () => {
      stream?.getTracks().forEach(t => t.stop());
    };
  }, []);

  const recordShot = useCallback(async (isMade: boolean) => {
    if (!sessionId || !user) return;

    const newShot: Shot = {
      id: Math.random().toString(36).substr(2, 9),
      sessionId,
      userId: user.uid,
      isMade,
      location: { x: 0.5, y: 0.5 },
      timestamp: new Date().toISOString(),
    };

    try {
      await addDoc(collection(db, `sessions/${sessionId}/shots`), newShot);
      
      setShots(prev => {
        const updated = [...prev, newShot];
        const madeCount = updated.filter(s => s.isMade).length;
        const sessionRef = doc(db, 'sessions', sessionId);
        updateDoc(sessionRef, {
          totalShots: updated.length,
          madeShots: madeCount,
          accuracy: madeCount / updated.length
        });
        return updated;
      });
      
      setLastShotResult(isMade ? 'made' : 'missed');
      setTimeout(() => setLastShotResult(null), 1500);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `sessions/${sessionId}/shots`);
    }
  }, [sessionId, user]);

  // Detection Loop
  useEffect(() => {
    if (isModelLoading || !stream || isCalibrating) return;

    let requestRef: number;
    
    const detect = async () => {
      if (!videoRef.current || !modelRef.current || isProcessing.current) {
        requestRef = requestAnimationFrame(detect);
        return;
      }

      isProcessing.current = true;
      
      try {
        const predictions = await modelRef.current.detect(videoRef.current);
        const ball = predictions.find(p => p.class === 'sports ball' && p.score > 0.4);

        if (ball && hoopZone) {
          const [bx, by, bw, bh] = ball.bbox;
          const ballCenterX = bx + bw / 2;
          const ballCenterY = by + bh / 2;
          
          // Normalize coordinates relative to video size
          const vw = videoRef.current.videoWidth;
          const vh = videoRef.current.videoHeight;
          const nx = ballCenterX / vw;
          const ny = ballCenterY / vh;

          if (lastBallPos.current) {
            const prev = lastBallPos.current;
            
            // Check if ball passed through hoop zone from top to bottom
            const isInsideHoopX = nx > hoopZone.x && nx < (hoopZone.x + hoopZone.width);
            const passedHoopY = prev.y < hoopZone.y && ny > (hoopZone.y + hoopZone.height / 2);

            if (isInsideHoopX && passedHoopY) {
              // Potential Make!
              recordShot(true);
              lastBallPos.current = null; // Reset to prevent double counting
            } else if (isInsideHoopX && ny > hoopZone.y + hoopZone.height && prev.y < hoopZone.y + hoopZone.height) {
              // Ball fell below hoop but didn't trigger make (could be a miss)
              // This is a simplified miss detection
              // recordShot(false);
            }
          }
          
          lastBallPos.current = { x: nx, y: ny, time: Date.now() };
        } else if (lastBallPos.current && (Date.now() - lastBallPos.current.time > 1000)) {
          // Ball lost for more than 1s, reset tracking
          lastBallPos.current = null;
        }
      } catch (err) {
        console.error('Detection error:', err);
      }

      isProcessing.current = false;
      requestRef = requestAnimationFrame(detect);
    };

    requestRef = requestAnimationFrame(detect);
    return () => cancelAnimationFrame(requestRef);
  }, [isModelLoading, stream, isCalibrating, hoopZone, recordShot]);

  const handleCanvasClick = (e: React.MouseEvent) => {
    if (!isCalibrating || !videoRef.current) return;
    
    const rect = (e.target as HTMLElement).getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const y = (e.clientY - rect.top) / rect.height;
    
    // Set hoop zone around the click point
    setHoopZone({
      x: x - 0.075,
      y: y - 0.05,
      width: 0.15,
      height: 0.1
    });
    setIsCalibrating(false);
  };

  const currentAccuracy = shots.length > 0 
    ? (shots.filter(s => s.isMade).length / shots.length) * 100 
    : 0;

  return (
    <div className="fixed inset-0 bg-black text-white overflow-hidden flex flex-col">
      {/* Camera Feed */}
      <div className="relative flex-1 bg-zinc-900 overflow-hidden">
        {cameraError ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-8 text-center space-y-6">
            <div className="w-20 h-20 bg-red-500/10 rounded-full flex items-center justify-center">
              <Camera className="w-10 h-10 text-red-500" />
            </div>
            <div className="space-y-2">
              <h3 className="text-xl font-black italic uppercase tracking-tight">Camera Error</h3>
              <p className="text-zinc-400 text-sm font-medium leading-relaxed">{cameraError}</p>
            </div>
            <button onClick={() => window.location.reload()} className="px-6 py-3 bg-white text-black font-bold rounded-xl active:scale-95 transition-all">Retry</button>
          </div>
        ) : (
          <>
            <video 
              ref={videoRef}
              autoPlay 
              playsInline 
              muted 
              className="w-full h-full object-cover opacity-80"
            />
            {/* Calibration Layer */}
            <div 
              className={`absolute inset-0 z-20 cursor-crosshair ${isCalibrating ? 'bg-black/40' : 'pointer-events-none'}`}
              onClick={handleCanvasClick}
            >
              {isCalibrating && (
                <div className="absolute inset-0 flex flex-col items-center justify-center p-10 text-center space-y-4">
                  <div className="w-24 h-24 border-4 border-orange-600 border-dashed rounded-full animate-spin-slow flex items-center justify-center">
                    <Crosshair className="w-10 h-10 text-orange-600" />
                  </div>
                  <div className="space-y-1">
                    <h3 className="text-2xl font-black italic uppercase tracking-tighter">Calibrate Hoop</h3>
                    <p className="text-zinc-300 text-sm font-medium">Tap the center of the basketball hoop on your screen to start AI tracking.</p>
                  </div>
                </div>
              )}
              
              {hoopZone && !isCalibrating && (
                <div 
                  className="absolute border-2 border-orange-600/50 rounded-full bg-orange-600/10 pointer-events-none"
                  style={{
                    left: `${hoopZone.x * 100}%`,
                    top: `${hoopZone.y * 100}%`,
                    width: `${hoopZone.width * 100}%`,
                    height: `${hoopZone.height * 100}%`,
                  }}
                >
                  <div className="absolute -top-6 left-1/2 -translate-x-1/2 text-[8px] font-black uppercase tracking-widest text-orange-600 bg-black/50 px-1 rounded">
                    Hoop Locked
                  </div>
                </div>
              )}
            </div>
          </>
        )}
        
        {/* Overlay UI */}
        <div className="absolute inset-0 pointer-events-none z-10">
          <div className="absolute inset-0 border-[20px] border-white/5" />
          <div className="absolute top-10 left-10 w-8 h-8 border-t-4 border-l-4 border-orange-600" />
          <div className="absolute top-10 right-10 w-8 h-8 border-t-4 border-r-4 border-orange-600" />
          <div className="absolute bottom-10 left-10 w-8 h-8 border-b-4 border-l-4 border-orange-600" />
          <div className="absolute bottom-10 right-10 w-8 h-8 border-b-4 border-r-4 border-orange-600" />
        </div>

        {/* Top Bar */}
        <div className="absolute top-0 left-0 right-0 p-6 flex items-center justify-between bg-gradient-to-b from-black/80 to-transparent z-30">
          <div className="flex items-center space-x-4">
            <div className="px-3 py-1 bg-orange-600 rounded-full text-[10px] font-black uppercase italic tracking-widest animate-pulse flex items-center gap-2">
              <div className="w-1.5 h-1.5 bg-white rounded-full" />
              AI Active
            </div>
            <div className="text-sm font-black italic uppercase tracking-tighter">
              {type} <span className="text-zinc-400">Drill</span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button 
              onClick={() => setIsCalibrating(true)}
              className="p-2 bg-white/10 backdrop-blur-md rounded-full border border-white/20 pointer-events-auto"
              title="Recalibrate"
            >
              <RefreshCcw className="w-5 h-5" />
            </button>
            <button 
              onClick={onClose}
              className="p-2 bg-white/10 backdrop-blur-md rounded-full border border-white/20 pointer-events-auto"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Loading Overlay */}
        {isModelLoading && (
          <div className="absolute inset-0 bg-black/80 z-50 flex flex-col items-center justify-center space-y-4">
            <div className="w-12 h-12 border-4 border-orange-600/20 border-t-orange-600 rounded-full animate-spin" />
            <p className="text-xs font-black uppercase tracking-widest text-orange-600">Initializing AI Models...</p>
          </div>
        )}

        {/* Shot Result Animation */}
        <AnimatePresence>
          {lastShotResult && (
            <motion.div
              initial={{ opacity: 0, scale: 0.5, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 1.5 }}
              className="absolute inset-0 flex items-center justify-center pointer-events-none z-40"
            >
              <div className={`text-8xl font-black italic uppercase tracking-tighter drop-shadow-2xl ${lastShotResult === 'made' ? 'text-green-500' : 'text-red-500'}`}>
                {lastShotResult === 'made' ? 'BUCKET' : 'MISS'}
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Stats HUD */}
        <div className="absolute bottom-32 left-6 right-6 flex items-end justify-between pointer-events-none z-30">
          <div className="space-y-1">
            <p className="text-[10px] font-black uppercase tracking-widest text-zinc-400">Accuracy</p>
            <p className="text-5xl font-black italic text-orange-600">{currentAccuracy.toFixed(0)}%</p>
          </div>
          <div className="text-right space-y-1">
            <p className="text-[10px] font-black uppercase tracking-widest text-zinc-400">Shots</p>
            <p className="text-5xl font-black italic">{shots.length}</p>
          </div>
        </div>
      </div>

      {/* Manual Fallback Controls */}
      <div className="h-32 bg-[#0a0a0a] border-t border-zinc-800 p-6 flex items-center justify-center space-x-8 z-30">
        <button
          onClick={() => recordShot(false)}
          className="w-16 h-16 bg-zinc-900 border border-zinc-800 rounded-full flex items-center justify-center text-red-500 active:scale-90 transition-all"
        >
          <XCircle className="w-8 h-8" />
        </button>
        
        <div className="relative">
          <div className="absolute -inset-4 bg-orange-600/20 blur-xl rounded-full animate-pulse" />
          <div className="w-20 h-20 bg-orange-600 rounded-full flex items-center justify-center shadow-2xl shadow-orange-600/40 relative z-10">
            <Scan className="w-10 h-10 text-white" />
          </div>
        </div>

        <button
          onClick={() => recordShot(true)}
          className="w-16 h-16 bg-zinc-900 border border-zinc-800 rounded-full flex items-center justify-center text-green-500 active:scale-90 transition-all"
        >
          <Check className="w-8 h-8" />
        </button>
      </div>

      {/* AI Helper Hint */}
      <div className="absolute bottom-40 left-1/2 -translate-x-1/2 px-4 py-2 bg-white/5 backdrop-blur-md border border-white/10 rounded-full flex items-center space-x-2 pointer-events-none z-30">
        <Zap className="w-3 h-3 text-orange-600" />
        <span className="text-[10px] font-bold uppercase tracking-widest text-zinc-400">
          AI is tracking the ball. Tap hoop to recalibrate.
        </span>
      </div>
    </div>
  );
}
