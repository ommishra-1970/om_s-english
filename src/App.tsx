import { GoogleGenAI, LiveServerMessage, Modality, Type } from "@google/genai";
import { Mic, MicOff, Volume2, VolumeX, AlertCircle, CheckCircle2, MessageSquare, Brain, ArrowRight, X, RefreshCw } from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { useEffect, useRef, useState, useCallback } from "react";

// --- Types ---
interface Correction {
  id: string;
  type: "mistake" | "suggestion";
  original: string;
  correction: string;
  explanation: string;
  timestamp: number;
}

interface Exercise {
  id: string;
  type: "fill-in-the-blank" | "reorder";
  question: string;
  options?: string[];
  correctAnswer: string;
  explanation: string;
}

// --- Constants ---
const MODEL = "gemini-3.1-flash-live-preview";
const VOICE_OPTIONS = ["Kore", "Leda", "Aoede", "Autonoe", "Despina", "Erinome"];
const SAMPLE_RATE = 16000;
// Your Cloudflare Worker URL (see cloudflare-worker/README.md to deploy).
// Keeps the real Gemini API key server-side; only short-lived tokens reach the browser.
const PROXY_URL = "https://om-s-english-gemini-proxy.ommishra1970.workers.dev";

export default function App() {
  const [isConnected, setIsConnected] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [corrections, setCorrections] = useState<Correction[]>([]);
  const [history, setHistory] = useState<Correction[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [status, setStatus] = useState<"idle" | "connecting" | "listening" | "speaking" | "error">("idle");
  const [transcript, setTranscript] = useState<string>("");
  const [speakingSpeed, setSpeakingSpeed] = useState<number>(1.0);
  const [selectedVoice, setSelectedVoice] = useState<string>(VOICE_OPTIONS[0]);
  const [errorDetail, setErrorDetail] = useState<{ title: string; message: string; action?: string } | null>(null);
  
  // Exercise State
  const [exercises, setExercises] = useState<Exercise[]>([]);
  const [showExercises, setShowExercises] = useState(false);
  const [isGeneratingExercises, setIsGeneratingExercises] = useState(false);
  const [currentExerciseIndex, setCurrentExerciseIndex] = useState(0);
  const [userAnswer, setUserAnswer] = useState("");
  const [exerciseFeedback, setExerciseFeedback] = useState<{ isCorrect: boolean; message: string } | null>(null);
  
  const aiRef = useRef<any>(null);
  const sessionRef = useRef<any>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioQueueRef = useRef<Int16Array[]>([]);
  const isPlayingRef = useRef(false);

  // --- Persistence ---
  useEffect(() => {
    const savedHistory = localStorage.getItem("oms_english_history");
    if (savedHistory) {
      try {
        setHistory(JSON.parse(savedHistory));
      } catch (e) {
        console.error("Failed to parse history", e);
      }
    }
  }, []);

  const saveToHistory = useCallback((newCorrections: Correction[]) => {
    setHistory(prev => {
      const updated = [...newCorrections, ...prev];
      // Keep last 100 corrections to avoid localStorage bloat
      const limited = updated.slice(0, 100);
      localStorage.setItem("oms_english_history", JSON.stringify(limited));
      return limited;
    });
  }, []);

  // --- Audio Handling ---

  const playNextInQueue = useCallback(async () => {
    if (audioQueueRef.current.length === 0 || isPlayingRef.current) return;

    isPlayingRef.current = true;
    const audioContext = audioContextRef.current;
    if (!audioContext) return;

    const pcmData = audioQueueRef.current.shift()!;
    const float32Data = new Float32Array(pcmData.length);
    for (let i = 0; i < pcmData.length; i++) {
      float32Data[i] = pcmData[i] / 32768.0;
    }

    const buffer = audioContext.createBuffer(1, float32Data.length, 24000); // Live API output is 24kHz
    buffer.getChannelData(0).set(float32Data);

    const source = audioContext.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = speakingSpeed;
    source.connect(audioContext.destination);
    
    source.onended = () => {
      isPlayingRef.current = false;
      playNextInQueue();
    };

    source.start();
    setStatus("speaking");
  }, []);

  const stopAudio = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current = null;
    }
    if (audioContextRef.current) {
      if (audioContextRef.current.state !== 'closed') {
        audioContextRef.current.close().catch(console.error);
      }
      audioContextRef.current = null;
    }
    isPlayingRef.current = false;
    audioQueueRef.current = [];
  }, []);

  const generateExercises = async (sourceCorrections: Correction[]) => {
    setIsGeneratingExercises(true);
    try {
      const prompt = `Based on these English mistakes and suggestions identified during a conversation, generate 3 targeted practice exercises.
      Mistakes/Suggestions:
      ${sourceCorrections.map(c => `- Original: "${c.original}", Correction: "${c.correction}", Explanation: "${c.explanation}"`).join('\n')}
      
      Generate a mix of "fill-in-the-blank" and "reorder" (sentence reordering) exercises.
      For "fill-in-the-blank", use underscores (____) for the blank.
      For "reorder", provide the words in a scrambled "options" array.
      
      Return the response as a JSON array of objects with the following structure:
      {
        "id": "unique_string",
        "type": "fill-in-the-blank" | "reorder",
        "question": "the question text",
        "options": ["word1", "word2", ...] // only for reorder
        "correctAnswer": "the full correct sentence",
        "explanation": "why this is correct"
      }`;

      const response = await fetch(`${PROXY_URL}/exercises`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  id: { type: "STRING" },
                  type: { type: "STRING", enum: ["fill-in-the-blank", "reorder"] },
                  question: { type: "STRING" },
                  options: { type: "ARRAY", items: { type: "STRING" } },
                  correctAnswer: { type: "STRING" },
                  explanation: { type: "STRING" }
                },
                required: ["id", "type", "question", "correctAnswer", "explanation"]
              }
            }
          }
        }),
      });

      if (!response.ok) {
        throw new Error(`Proxy request failed: ${response.status}`);
      }

      const data = await response.json();
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      const generatedExercises = JSON.parse(text);
      setExercises(generatedExercises);
      setShowExercises(true);
      setCurrentExerciseIndex(0);
      setUserAnswer("");
      setExerciseFeedback(null);
    } catch (err) {
      console.error("Error generating exercises:", err);
    } finally {
      setIsGeneratingExercises(false);
    }
  };

  const disconnect = useCallback(() => {
    if (sessionRef.current) {
      try {
        sessionRef.current.close();
      } catch (e) {
        console.error("Error closing session:", e);
      }
      sessionRef.current = null;
    }
    stopAudio();
    setIsConnected(false);
    setStatus("idle");

    // Save to history and generate exercises if there are corrections
    if (corrections.length > 0) {
      saveToHistory(corrections);
      generateExercises(corrections);
    }
  }, [stopAudio, corrections, saveToHistory]);

  const startAudio = useCallback(async () => {
    try {
      const audioContext = new AudioContext({ sampleRate: SAMPLE_RATE });
      audioContextRef.current = audioContext;

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const source = audioContext.createMediaStreamSource(stream);
      const processor = audioContext.createScriptProcessor(4096, 1, 1);
      processorRef.current = processor;

      processor.onaudioprocess = (e) => {
        if (!sessionRef.current) return;

        try {
          const inputData = e.inputBuffer.getChannelData(0);
          // Convert Float32 to Int16
          const pcmData = new Int16Array(inputData.length);
          for (let i = 0; i < inputData.length; i++) {
            pcmData[i] = Math.max(-1, Math.min(1, inputData[i])) * 0x7FFF;
          }

          // Send to Gemini
          const base64Data = btoa(String.fromCharCode(...new Uint8Array(pcmData.buffer)));
          sessionRef.current.sendRealtimeInput({
            audio: { data: base64Data, mimeType: `audio/pcm;rate=${SAMPLE_RATE}` }
          });
        } catch (err) {
          // Ignore errors if session is closing
          console.debug("Audio process error (likely session closing):", err);
        }
      };

      source.connect(processor);
      processor.connect(audioContext.destination);
    } catch (err: any) {
      console.error("Error accessing microphone:", err);
      setStatus("error");
      if (err.name === 'NotAllowedError') {
        setErrorDetail({
          title: "Microphone Access Denied",
          message: "Khusi needs your microphone to hear you speak. Please enable microphone access in your browser settings.",
          action: "Click the lock icon in your address bar to reset permissions."
        });
      } else if (err.name === 'NotFoundError') {
        setErrorDetail({
          title: "Microphone Not Found",
          message: "We couldn't find a microphone connected to your device. Please check your hardware connection.",
          action: "Ensure your microphone is plugged in and recognized by your system."
        });
      } else {
        setErrorDetail({
          title: "Audio Initialization Failed",
          message: "Something went wrong while setting up your audio. Please try refreshing the page.",
          action: "Try closing other apps that might be using your microphone."
        });
      }
      disconnect();
    }
  }, [disconnect]);

  // --- Session Management ---

  const connect = async () => {
    setStatus("connecting");
    setErrorDetail(null);
    try {
      // Fetch a short-lived ephemeral token from our proxy instead of using
      // a raw API key client-side. The real key stays on the server.
      const tokenRes = await fetch(`${PROXY_URL}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ voice: selectedVoice }),
      });
      if (!tokenRes.ok) {
        throw new Error(`Could not get session token (${tokenRes.status})`);
      }
      const { token } = await tokenRes.json();

      const ai = new GoogleGenAI({ apiKey: token });
      aiRef.current = ai;

      const session = await ai.live.connect({
        model: MODEL,
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: selectedVoice } },
            languageCode: "en-IN"
          },
          systemInstruction: `You are Khusi, a friendly and encouraging female Indian English tutor. 
          Your goal is to help the user improve their spoken English. 
          Speak with a natural, clear Indian accent. 
          
          Current Speaking Speed: ${speakingSpeed === 0.8 ? 'Slow' : speakingSpeed === 1.2 ? 'Fast' : 'Normal'}. 
          Please adjust your speaking pace and cadence to match this speed naturally.
          
          CRITICAL: Do NOT start the conversation or respond to anything until the user says "Hello Khusi". 
          Once they say "Hello Khusi", greet them warmly and start the lesson.
          
          Your tasks:
          1. Respond naturally to the user's conversation. 
          2. Gently correct grammatical errors or pronunciation mistakes using 'report_mistake'.
          3. Suggest alternative vocabulary words or phrases that could make the user's English more fluent and sophisticated using 'suggest_improvement'.
          
          Keep the conversation flowing, supportive, and professional.`,
          tools: [
            {
              functionDeclarations: [
                {
                  name: "report_mistake",
                  description: "Reports a grammatical or spoken mistake made by the user.",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      original: { type: Type.STRING, description: "The phrase the user said." },
                      correction: { type: Type.STRING, description: "The corrected version of the phrase." },
                      explanation: { type: Type.STRING, description: "A brief explanation of why it was wrong." }
                    },
                    required: ["original", "correction", "explanation"]
                  }
                },
                {
                  name: "suggest_improvement",
                  description: "Suggests a more sophisticated or fluent way to express something.",
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      original: { type: Type.STRING, description: "The phrase the user said." },
                      suggestion: { type: Type.STRING, description: "A more sophisticated or fluent alternative." },
                      reason: { type: Type.STRING, description: "Why this alternative is better in this context." }
                    },
                    required: ["original", "suggestion", "reason"]
                  }
                }
              ]
            }
          ],
          outputAudioTranscription: {},
          inputAudioTranscription: {}
        },
        callbacks: {
          onopen: () => {
            setIsConnected(true);
            setStatus("listening");
            startAudio();
          },
          onmessage: async (message: LiveServerMessage) => {
            // Handle Audio Output
            const audioData = message.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
            if (audioData) {
              const binary = atob(audioData);
              const bytes = new Uint8Array(binary.length);
              for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
              const pcmData = new Int16Array(bytes.buffer);
              audioQueueRef.current.push(pcmData);
              playNextInQueue();
            }

            // Handle Tool Calls (Corrections & Suggestions)
            const toolCalls = message.serverContent?.modelTurn?.parts?.filter(p => p.functionCall);
            if (toolCalls) {
              toolCalls.forEach(part => {
                if (part.functionCall?.name === "report_mistake") {
                  const args = part.functionCall.args as any;
                  const newCorrection: Correction = {
                    id: Math.random().toString(36).substr(2, 9),
                    type: "mistake",
                    original: args.original,
                    correction: args.correction,
                    explanation: args.explanation,
                    timestamp: Date.now()
                  };
                  setCorrections(prev => [newCorrection, ...prev]);
                  
                  // Send response back to model (required)
                  sessionRef.current?.sendToolResponse({
                    functionResponses: [{
                      name: "report_mistake",
                      id: part.functionCall.id,
                      response: { success: true }
                    }]
                  });
                } else if (part.functionCall?.name === "suggest_improvement") {
                  const args = part.functionCall.args as any;
                  const newCorrection: Correction = {
                    id: Math.random().toString(36).substr(2, 9),
                    type: "suggestion",
                    original: args.original,
                    correction: args.suggestion,
                    explanation: args.reason,
                    timestamp: Date.now()
                  };
                  setCorrections(prev => [newCorrection, ...prev]);
                  
                  // Send response back to model (required)
                  sessionRef.current?.sendToolResponse({
                    functionResponses: [{
                      name: "suggest_improvement",
                      id: part.functionCall.id,
                      response: { success: true }
                    }]
                  });
                }
              });
            }

            // Handle Transcriptions
            if (message.serverContent?.modelTurn?.parts?.[0]?.text) {
               // Model text response (if any)
            }
            
            if (message.serverContent?.interrupted) {
              audioQueueRef.current = [];
              isPlayingRef.current = false;
              setStatus("listening");
            }

            // Check if model finished speaking
            if (message.serverContent?.turnComplete) {
              setStatus("listening");
            }
          },
          onclose: () => {
            setIsConnected(false);
            setStatus("idle");
            sessionRef.current = null;
            stopAudio();
          },
          onerror: (err) => {
            console.error("Live API Error:", err);
            setStatus("error");
            setErrorDetail({
              title: "Connection Lost",
              message: "The connection to Khusi was interrupted. This could be due to a network issue or an API limit.",
              action: "Please check your internet connection and try again."
            });
            sessionRef.current = null;
            stopAudio();
          }
        }
      });

      sessionRef.current = session;
    } catch (err: any) {
      console.error("Connection failed:", err);
      setStatus("error");
      const isApiKeyError = 
        err.message === "API_KEY_MISSING" || 
        err.message?.includes("API key") || 
        err.message?.includes("401") ||
        err.message?.includes("Unauthorized");

      if (isApiKeyError) {
        setErrorDetail({
          title: "API Key Issue",
          message: "The Gemini API key is not configured correctly or is missing. This is required for Khusi to function.",
          action: "Please ensure your GEMINI_API_KEY is correctly set in the Secrets panel in AI Studio."
        });
      } else {
        setErrorDetail({
          title: "Connection Failed",
          message: "We couldn't establish a connection with the AI server. Please try again in a few moments.",
          action: "Check your internet connection and ensure you're not behind a restrictive firewall."
        });
      }
    }
  };

  const handleCheckAnswer = () => {
    const current = exercises[currentExerciseIndex];
    const isCorrect = userAnswer.trim().toLowerCase().replace(/[.,!?]/g, "") === 
                      current.correctAnswer.trim().toLowerCase().replace(/[.,!?]/g, "");
    
    setExerciseFeedback({
      isCorrect,
      message: isCorrect ? "Excellent! You got it right." : `Not quite. The correct answer is: "${current.correctAnswer}"`
    });
  };

  const nextExercise = () => {
    if (currentExerciseIndex < exercises.length - 1) {
      setCurrentExerciseIndex(prev => prev + 1);
      setUserAnswer("");
      setExerciseFeedback(null);
    } else {
      setShowExercises(false);
    }
  };

  useEffect(() => {
    return () => {
      if (sessionRef.current) {
        sessionRef.current.close();
      }
      stopAudio();
    };
  }, [stopAudio]);

  const toggleConnection = () => {
    if (isConnected) {
      disconnect();
    } else {
      connect();
    }
  };

  return (
    <div className="min-h-screen bg-[#FDFCFB] text-[#2D2D2D] font-sans selection:bg-orange-100">
      {/* Header */}
      <header className="border-b border-gray-100 bg-white/80 backdrop-blur-md sticky top-0 z-50">
        <div className="max-w-5xl mx-auto px-6 h-20 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-orange-500 rounded-xl flex items-center justify-center shadow-lg shadow-orange-200">
              <Volume2 className="text-white w-6 h-6" />
            </div>
            <div>
              <h1 className="text-xl font-bold tracking-tight">Om's English</h1>
              <p className="text-xs text-gray-400 font-medium uppercase tracking-widest">Personal Tutor</p>
            </div>
          </div>
          
          <div className="flex items-center gap-4">
            <button
              onClick={() => setShowHistory(true)}
              className="hidden md:flex items-center gap-2 text-sm font-bold text-gray-500 hover:text-orange-500 transition-colors"
            >
              <RefreshCw className="w-4 h-4" />
              Review Session
            </button>
            {/* Speed Selector */}
            <div className="hidden md:flex items-center bg-gray-50 rounded-xl p-1 border border-gray-100">
              {[
                { label: 'Slow', value: 0.8 },
                { label: 'Normal', value: 1.0 },
                { label: 'Fast', value: 1.2 }
              ].map((speed) => (
                <button
                  key={speed.value}
                  onClick={() => setSpeakingSpeed(speed.value)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${
                    speakingSpeed === speed.value 
                      ? 'bg-white text-orange-600 shadow-sm' 
                      : 'text-gray-400 hover:text-gray-600'
                  }`}
                >
                  {speed.label}
                </button>
              ))}
            </div>

            {/* Voice Selector */}
            <select
              value={selectedVoice}
              onChange={(e) => setSelectedVoice(e.target.value)}
              disabled={isConnected}
              className="hidden md:block text-xs font-bold bg-gray-50 border border-gray-100 rounded-xl px-3 py-2 text-gray-500 disabled:opacity-50"
              title="Voice (changes apply on next session)"
            >
              {VOICE_OPTIONS.map((v) => (
                <option key={v} value={v}>{v}</option>
              ))}
            </select>

            <div className={`flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold ${
              status === 'error' ? 'bg-red-50 text-red-600' :
              isConnected ? 'bg-green-50 text-green-600' : 'bg-gray-50 text-gray-500'
            }`}>
              <div className={`w-2 h-2 rounded-full ${
                status === 'error' ? 'bg-red-500 animate-pulse' :
                isConnected ? 'bg-green-500 animate-pulse' : 'bg-gray-300'
              }`} />
              {status === 'idle' && "Ready"}
              {status === 'connecting' && "Connecting..."}
              {status === 'listening' && "Listening"}
              {status === 'speaking' && "Tutor Speaking"}
              {status === 'error' && "Connection Error"}
            </div>
          </div>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-6 py-12 grid grid-cols-1 lg:grid-cols-12 gap-12">
        {/* Left Column: Interaction */}
        <div className="lg:col-span-7 flex flex-col items-center justify-center min-h-[500px] bg-white rounded-3xl border border-gray-100 shadow-sm p-12 relative overflow-hidden">
          {/* Background Decoration */}
          <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-orange-400 to-orange-600" />
          
          <div className="relative z-10 flex flex-col items-center">
            {/* Visualizer Circle */}
            <div className="relative mb-12">
              <AnimatePresence>
                {status === 'speaking' && (
                  <>
                    <motion.div
                      initial={{ scale: 0.8, opacity: 0 }}
                      animate={{ scale: 1.5, opacity: 0.2 }}
                      exit={{ scale: 0.8, opacity: 0 }}
                      transition={{ repeat: Infinity, duration: 2, ease: "easeOut" }}
                      className="absolute inset-0 bg-orange-400 rounded-full"
                    />
                    <motion.div
                      initial={{ scale: 0.8, opacity: 0 }}
                      animate={{ scale: 1.2, opacity: 0.3 }}
                      exit={{ scale: 0.8, opacity: 0 }}
                      transition={{ repeat: Infinity, duration: 2, delay: 0.5, ease: "easeOut" }}
                      className="absolute inset-0 bg-orange-500 rounded-full"
                    />
                  </>
                )}
              </AnimatePresence>
              
              <div className={`w-48 h-48 rounded-full flex items-center justify-center transition-all duration-500 shadow-2xl relative z-20 ${
                isConnected ? 'bg-orange-500 scale-105' : 'bg-gray-100'
              }`}>
                {isConnected ? (
                  <Volume2 className="w-20 h-20 text-white" />
                ) : (
                  <VolumeX className="w-20 h-20 text-gray-300" />
                )}
              </div>
            </div>

            <h2 className="text-2xl font-semibold mb-2 text-center">
              {isConnected ? "Conversation in Progress" : "Start Your Lesson"}
            </h2>
            <p className="text-gray-400 text-center mb-10 max-w-xs">
              {isConnected 
                ? "Say \"Hello Khusi\" to start your conversation with your tutor."
                : "Connect to start a real-time voice conversation with your AI English tutor Khusi."}
            </p>

            <button
              onClick={toggleConnection}
              disabled={status === 'connecting'}
              className={`group relative flex items-center gap-3 px-10 py-5 rounded-2xl font-bold text-lg transition-all active:scale-95 shadow-xl ${
                isConnected 
                  ? 'bg-red-50 text-red-600 hover:bg-red-100 shadow-red-100' 
                  : 'bg-orange-500 text-white hover:bg-orange-600 shadow-orange-200'
              } disabled:opacity-50 disabled:cursor-not-allowed`}
            >
              {status === 'connecting' ? (
                <div className="w-6 h-6 border-3 border-white/30 border-t-white rounded-full animate-spin" />
              ) : isConnected ? (
                <>
                  <MicOff className="w-6 h-6" />
                  End Session
                </>
              ) : (
                <>
                  <Mic className="w-6 h-6" />
                  Start Speaking
                </>
              )}
            </button>
          </div>
        </div>

        {/* Right Column: Corrections */}
        <div className="lg:col-span-5 flex flex-col h-full">
          <div className="flex items-center justify-between mb-6">
            <h3 className="text-lg font-bold flex items-center gap-2">
              <AlertCircle className="w-5 h-5 text-orange-500" />
              Live Corrections
            </h3>
            <span className="text-xs font-bold bg-gray-100 px-2 py-1 rounded text-gray-500">
              {corrections.length} Identified
            </span>
          </div>

          <div className="flex-1 space-y-4 overflow-y-auto max-h-[600px] pr-2 custom-scrollbar">
            <AnimatePresence initial={false}>
              {corrections.length === 0 ? (
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  className="flex flex-col items-center justify-center py-20 text-center border-2 border-dashed border-gray-100 rounded-3xl"
                >
                  <div className="w-12 h-12 bg-gray-50 rounded-full flex items-center justify-center mb-4">
                    <CheckCircle2 className="w-6 h-6 text-gray-300" />
                  </div>
                  <p className="text-sm text-gray-400 font-medium">No feedback yet.<br/>Say "Hello Khusi" to start!</p>
                </motion.div>
              ) : (
                corrections.map((item) => (
                  <motion.div
                    key={item.id}
                    initial={{ x: 20, opacity: 0 }}
                    animate={{ x: 0, opacity: 1 }}
                    className={`bg-white border rounded-2xl p-5 shadow-sm hover:shadow-md transition-shadow group ${
                      item.type === 'mistake' ? 'border-red-100' : 'border-blue-100'
                    }`}
                  >
                    <div className="flex items-start gap-4">
                      <div className={`mt-1 w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 ${
                        item.type === 'mistake' ? 'bg-red-50' : 'bg-blue-50'
                      }`}>
                        {item.type === 'mistake' ? (
                          <AlertCircle className="w-4 h-4 text-red-500" />
                        ) : (
                          <MessageSquare className="w-4 h-4 text-blue-500" />
                        )}
                      </div>
                      <div className="flex-1">
                        <div className="mb-3">
                          <p className="text-xs font-bold text-gray-400 uppercase tracking-wider mb-1">You Said</p>
                          <p className={`text-gray-600 italic ${item.type === 'mistake' ? 'line-through decoration-red-300' : ''}`}>"{item.original}"</p>
                        </div>
                        <div className="mb-3">
                          <p className={`text-xs font-bold uppercase tracking-wider mb-1 ${
                            item.type === 'mistake' ? 'text-red-500' : 'text-blue-500'
                          }`}>
                            {item.type === 'mistake' ? 'Correction' : 'Fluency Suggestion'}
                          </p>
                          <p className="text-gray-900 font-semibold text-lg">"{item.correction}"</p>
                        </div>
                        <div className="pt-3 border-t border-gray-50">
                          <p className="text-sm text-gray-500 leading-relaxed">
                            <span className="font-bold text-gray-700">{item.type === 'mistake' ? 'Why:' : 'Benefit:'}</span> {item.explanation}
                          </p>
                        </div>
                      </div>
                    </div>
                  </motion.div>
                ))
              )}
            </AnimatePresence>
          </div>

          {/* Tips Section */}
          <div className="mt-8 p-6 bg-orange-50 rounded-3xl border border-orange-100">
            <h4 className="text-sm font-bold text-orange-800 mb-2 flex items-center gap-2">
              <MessageSquare className="w-4 h-4" />
              Tutor Tip
            </h4>
            <p className="text-sm text-orange-700 leading-relaxed">
              Try to speak in full sentences. Don't worry about mistakes—that's how we learn! I'll be here to guide you.
            </p>
          </div>
        </div>
      </main>

      {/* Review Session Modal */}
      <AnimatePresence>
        {showHistory && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[100] bg-black/40 backdrop-blur-sm flex items-center justify-center p-6"
          >
            <motion.div
              initial={{ scale: 0.9, y: 20 }}
              animate={{ scale: 1, y: 0 }}
              exit={{ scale: 0.9, y: 20 }}
              className="bg-white w-full max-w-3xl rounded-3xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
            >
              <div className="bg-gray-900 p-8 text-white flex items-center justify-between">
                <div>
                  <h3 className="text-2xl font-bold flex items-center gap-3">
                    <RefreshCw className="w-8 h-8 text-orange-500" />
                    Review Session
                  </h3>
                  <p className="text-gray-400 mt-1">Revisit your past mistakes and suggestions</p>
                </div>
                <button 
                  onClick={() => setShowHistory(false)}
                  className="p-2 hover:bg-white/10 rounded-full transition-colors"
                >
                  <X className="w-6 h-6" />
                </button>
              </div>

              <div className="p-8 flex-1 overflow-y-auto custom-scrollbar">
                {history.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-20 text-center">
                    <div className="w-16 h-16 bg-gray-50 rounded-full flex items-center justify-center mb-4">
                      <CheckCircle2 className="w-8 h-8 text-gray-200" />
                    </div>
                    <h4 className="text-xl font-bold text-gray-900 mb-2">No History Yet</h4>
                    <p className="text-gray-500">Start a conversation with Khusi to begin tracking your progress!</p>
                  </div>
                ) : (
                  <div className="space-y-6">
                    <div className="flex items-center justify-between mb-4">
                      <h4 className="font-bold text-gray-900">Past Corrections ({history.length})</h4>
                      <button
                        onClick={() => {
                          setShowHistory(false);
                          generateExercises(history.slice(0, 5)); // Practice last 5
                        }}
                        className="text-sm font-bold text-orange-500 hover:text-orange-600 flex items-center gap-2"
                      >
                        <Brain className="w-4 h-4" />
                        Practice Recent
                      </button>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {history.map((item) => (
                        <div 
                          key={item.id}
                          className={`border rounded-2xl p-4 transition-all hover:border-orange-200 ${
                            item.type === 'mistake' ? 'bg-red-50/30 border-red-100' : 'bg-blue-50/30 border-blue-100'
                          }`}
                        >
                          <div className="flex items-center gap-2 mb-2">
                            {item.type === 'mistake' ? (
                              <AlertCircle className="w-4 h-4 text-red-500" />
                            ) : (
                              <MessageSquare className="w-4 h-4 text-blue-500" />
                            )}
                            <span className={`text-[10px] font-bold uppercase tracking-widest ${
                              item.type === 'mistake' ? 'text-red-500' : 'text-blue-500'
                            }`}>
                              {item.type === 'mistake' ? 'Mistake' : 'Suggestion'}
                            </span>
                            <span className="text-[10px] text-gray-400 ml-auto">
                              {new Date(item.timestamp).toLocaleDateString()}
                            </span>
                          </div>
                          <p className="text-sm text-gray-500 italic mb-1 line-through decoration-red-200">"{item.original}"</p>
                          <p className="text-sm font-bold text-gray-900 mb-2">"{item.correction}"</p>
                          <p className="text-xs text-gray-500 leading-relaxed border-t border-white/50 pt-2">{item.explanation}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="p-8 bg-gray-50 border-t border-gray-100 flex justify-end gap-4">
                <button
                  onClick={() => {
                    if (window.confirm("Are you sure you want to clear your entire history?")) {
                      setHistory([]);
                      localStorage.removeItem("oms_english_history");
                    }
                  }}
                  className="px-6 py-3 text-sm font-bold text-red-500 hover:text-red-600 transition-colors"
                >
                  Clear History
                </button>
                <button
                  onClick={() => setShowHistory(false)}
                  className="px-8 py-3 bg-gray-900 text-white font-bold rounded-xl hover:bg-black transition-all active:scale-95"
                >
                  Close
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Exercise Modal */}
      <AnimatePresence>
        {showExercises && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[100] bg-black/40 backdrop-blur-sm flex items-center justify-center p-6"
          >
            <motion.div
              initial={{ scale: 0.9, y: 20 }}
              animate={{ scale: 1, y: 0 }}
              exit={{ scale: 0.9, y: 20 }}
              className="bg-white w-full max-w-2xl rounded-3xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
            >
              <div className="bg-orange-500 p-8 text-white flex items-center justify-between">
                <div>
                  <h3 className="text-2xl font-bold flex items-center gap-3">
                    <Brain className="w-8 h-8" />
                    Practice Session
                  </h3>
                  <p className="text-orange-100 mt-1">Based on your recent conversation with Khusi</p>
                </div>
                <button 
                  onClick={() => setShowExercises(false)}
                  className="p-2 hover:bg-white/10 rounded-full transition-colors"
                >
                  <X className="w-6 h-6" />
                </button>
              </div>

              <div className="p-8 flex-1 overflow-y-auto">
                <div className="mb-8 flex items-center justify-between">
                  <span className="text-sm font-bold text-gray-400 uppercase tracking-widest">
                    Exercise {currentExerciseIndex + 1} of {exercises.length}
                  </span>
                  <div className="flex gap-1">
                    {exercises.map((_, idx) => (
                      <div 
                        key={idx} 
                        className={`h-1.5 w-8 rounded-full transition-colors ${
                          idx === currentExerciseIndex ? 'bg-orange-500' : 
                          idx < currentExerciseIndex ? 'bg-green-500' : 'bg-gray-100'
                        }`}
                      />
                    ))}
                  </div>
                </div>

                <div className="mb-8">
                  <div className="inline-block px-3 py-1 rounded-lg bg-orange-50 text-orange-600 text-xs font-bold uppercase mb-4">
                    {exercises[currentExerciseIndex].type.replace(/-/g, ' ')}
                  </div>
                  <h4 className="text-xl font-medium leading-relaxed text-gray-800">
                    {exercises[currentExerciseIndex].question}
                  </h4>
                  
                  {exercises[currentExerciseIndex].type === 'reorder' && (
                    <div className="mt-6 flex flex-wrap gap-2">
                      {exercises[currentExerciseIndex].options?.map((opt, i) => (
                        <div key={i} className="px-4 py-2 bg-gray-50 border border-gray-200 rounded-xl text-sm font-medium text-gray-600">
                          {opt}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-6">
                  <div>
                    <label className="block text-xs font-bold text-gray-400 uppercase mb-2">Your Answer</label>
                    <textarea
                      value={userAnswer}
                      onChange={(e) => setUserAnswer(e.target.value)}
                      placeholder="Type your answer here..."
                      className="w-full p-4 bg-gray-50 border border-gray-200 rounded-2xl focus:ring-2 focus:ring-orange-500 focus:border-transparent outline-none transition-all resize-none h-24"
                      disabled={!!exerciseFeedback}
                    />
                  </div>

                  {exerciseFeedback && (
                    <motion.div
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      className={`p-6 rounded-2xl border ${
                        exerciseFeedback.isCorrect ? 'bg-green-50 border-green-100 text-green-800' : 'bg-red-50 border-red-100 text-red-800'
                      }`}
                    >
                      <div className="flex items-start gap-3">
                        {exerciseFeedback.isCorrect ? (
                          <CheckCircle2 className="w-6 h-6 text-green-500 flex-shrink-0" />
                        ) : (
                          <AlertCircle className="w-6 h-6 text-red-500 flex-shrink-0" />
                        )}
                        <div>
                          <p className="font-bold mb-1">{exerciseFeedback.isCorrect ? "Correct!" : "Keep Trying"}</p>
                          <p className="text-sm opacity-90">{exerciseFeedback.message}</p>
                          <p className="mt-3 text-xs font-bold uppercase opacity-60">Explanation</p>
                          <p className="text-sm italic">{exercises[currentExerciseIndex].explanation}</p>
                        </div>
                      </div>
                    </motion.div>
                  )}
                </div>
              </div>

              <div className="p-8 bg-gray-50 border-t border-gray-100 flex justify-end gap-4">
                {!exerciseFeedback ? (
                  <button
                    onClick={handleCheckAnswer}
                    disabled={!userAnswer.trim()}
                    className="px-8 py-3 bg-orange-500 text-white font-bold rounded-xl hover:bg-orange-600 transition-all active:scale-95 disabled:opacity-50"
                  >
                    Check Answer
                  </button>
                ) : (
                  <button
                    onClick={nextExercise}
                    className="px-8 py-3 bg-gray-900 text-white font-bold rounded-xl hover:bg-black transition-all active:scale-95 flex items-center gap-2"
                  >
                    {currentExerciseIndex < exercises.length - 1 ? "Next Exercise" : "Finish Practice"}
                    <ArrowRight className="w-5 h-5" />
                  </button>
                )}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Generating Exercises Loader */}
      <AnimatePresence>
        {isGeneratingExercises && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[110] bg-white/90 backdrop-blur-md flex flex-col items-center justify-center p-6 text-center"
          >
            <div className="w-20 h-20 bg-orange-500 rounded-3xl flex items-center justify-center shadow-2xl shadow-orange-200 mb-8 animate-bounce">
              <Brain className="text-white w-10 h-10" />
            </div>
            <h3 className="text-2xl font-bold mb-2">Creating Your Practice Session</h3>
            <p className="text-gray-500 max-w-xs">
              Khusi is analyzing your conversation to create targeted exercises just for you...
            </p>
            <div className="mt-8 flex gap-2">
              <div className="w-2 h-2 bg-orange-500 rounded-full animate-bounce" style={{ animationDelay: '0s' }} />
              <div className="w-2 h-2 bg-orange-500 rounded-full animate-bounce" style={{ animationDelay: '0.2s' }} />
              <div className="w-2 h-2 bg-orange-500 rounded-full animate-bounce" style={{ animationDelay: '0.4s' }} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Error Modal */}
      <AnimatePresence>
        {status === 'error' && errorDetail && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[120] bg-black/40 backdrop-blur-sm flex items-center justify-center p-6"
          >
            <motion.div
              initial={{ scale: 0.9, y: 20 }}
              animate={{ scale: 1, y: 0 }}
              exit={{ scale: 0.9, y: 20 }}
              className="bg-white w-full max-w-md rounded-3xl shadow-2xl overflow-hidden p-8 text-center"
            >
              <div className="w-16 h-16 bg-red-50 rounded-full flex items-center justify-center mx-auto mb-6">
                <AlertCircle className="w-8 h-8 text-red-500" />
              </div>
              <h3 className="text-xl font-bold mb-3 text-gray-900">{errorDetail.title}</h3>
              <p className="text-gray-500 mb-6 leading-relaxed">
                {errorDetail.message}
              </p>
              {errorDetail.action && (
                <div className="bg-gray-50 rounded-2xl p-4 mb-8 text-sm text-gray-600 italic">
                  <span className="font-bold not-italic block mb-1 text-gray-400 uppercase tracking-widest text-[10px]">Suggested Step</span>
                  {errorDetail.action}
                </div>
              )}
              <button
                onClick={() => {
                  setStatus('idle');
                  setErrorDetail(null);
                }}
                className="w-full py-4 bg-gray-900 text-white font-bold rounded-2xl hover:bg-black transition-all active:scale-95"
              >
                Dismiss
              </button>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <style dangerouslySetInnerHTML={{ __html: `
        .custom-scrollbar::-webkit-scrollbar {
          width: 4px;
        }
        .custom-scrollbar::-webkit-scrollbar-track {
          background: transparent;
        }
        .custom-scrollbar::-webkit-scrollbar-thumb {
          background: #E5E7EB;
          border-radius: 10px;
        }
        .custom-scrollbar::-webkit-scrollbar-thumb:hover {
          background: #D1D5DB;
        }
      `}} />
    </div>
  );
}
