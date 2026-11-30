// Sign in: e-mail one-time code (in this mock it is in the backend's test mailbox).
import { useState } from 'react';
import type { Api } from '../api.ts';
import { ApiError } from '../api.ts';

export default function SignIn({ api, onAuth }: { api: Api; onAuth: (token: string, email: string) => void }) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const send = async () => {
    setError('');
    setBusy(true);
    try {
      await api.requestCode(email);
      setSent(true);
    } catch (e) {
      setError(e instanceof ApiError ? 'Could not send the code' : 'Could not send the code');
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    setError('');
    setBusy(true);
    try {
      const token = await api.verifyCode(email, code);
      onAuth(token, email);
    } catch (e) {
      setError(e instanceof ApiError && e.status === 401 ? 'Invalid code' : 'Could not sign in');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h1>Sign in</h1>
      <p>Enter your e-mail, then the 6-digit code sent to it.</p>
      <input data-testid="email-input" type="email" value={email} placeholder="you@example.test" onChange={(e) => setEmail(e.target.value)} />
      <button data-testid="send-code-button" type="button" onClick={send} disabled={busy || email === ''}>Send code</button>
      {sent && <p>Code sent.</p>}
      <input data-testid="code-input" type="text" value={code} placeholder="6-digit code" onChange={(e) => setCode(e.target.value)} />
      <button data-testid="verify-code-button" type="button" onClick={verify} disabled={busy || code === ''}>Verify</button>
      {error !== '' && <p data-testid="signin-error-text" className="error-text">{error}</p>}
    </section>
  );
}
