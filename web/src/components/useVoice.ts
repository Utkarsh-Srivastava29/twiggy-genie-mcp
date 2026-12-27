import { useCallback, useMemo, useRef, useState } from "react";

/** Speech in (Web Speech API, en-IN so Hinglish works) and speech out (speechSynthesis). */
export function useVoice(onFinal: (text: string) => void) {
  const Recognition = useMemo(() => (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition, []);
  const [listening, setListening] = useState(false);
  const [speakOn, setSpeakOn] = useState(false);
  const rec = useRef<any>(null);

  const toggleListen = useCallback(() => {
    if (!Recognition) return;
    if (listening) {
      rec.current?.stop();
      return;
    }
    const r = new Recognition();
    r.lang = "en-IN";
    r.interimResults = false;
    r.onresult = (e: any) => {
      const text = e.results?.[0]?.[0]?.transcript;
      if (text) onFinal(text);
    };
    r.onend = () => setListening(false);
    r.onerror = () => setListening(false);
    rec.current = r;
    setListening(true);
    r.start();
  }, [Recognition, listening, onFinal]);

  const speak = useCallback((text: string) => {
    if (!("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text.replace(/\*\*/g, "").replace(/₹/g, "rupees ").slice(0, 400));
    u.lang = "en-IN";
    window.speechSynthesis.speak(u);
  }, []);

  return { supported: !!Recognition, listening, toggleListen, speakOn, toggleSpeak: () => setSpeakOn((v) => !v), speak };
}
