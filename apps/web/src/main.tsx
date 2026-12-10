import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

function App() {
  const [status, setStatus] = useState('Checking API…');
  useEffect(() => {
    const controller = new AbortController();
    const base = import.meta.env.VITE_API_URL ?? 'http://localhost:4200/api';
    fetch(`${base}/health`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('Health check failed');
        const data: { status?: string } = await response.json();
        setStatus(data.status === 'ok' ? 'API online' : 'Unexpected API response');
      })
      .catch(() => { if (!controller.signal.aborted) setStatus('API unavailable'); });
    return () => controller.abort();
  }, []);
  return <main><h1>AI Knowledge Assistant</h1><p role="status">{status}</p><p>Foundation release — AI features are not yet implemented.</p></main>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
