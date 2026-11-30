// Sign in: e-mail one-time code (in this mock it is in the backend's test mailbox).
import { useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import type { Api } from '../api.ts';
import { ApiError } from '../api.ts';

export default function SignIn({ api, onAuth }: { api: Api; onAuth: (email: string) => void }) {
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
    } catch {
      setError('Could not send the code');
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    setError('');
    setBusy(true);
    try {
      await api.verifyCode(email, code);
      onAuth(email);
    } catch (e) {
      setError(e instanceof ApiError && e.status === 401 ? 'Invalid code' : 'Could not sign in');
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.screen}>
      <Text style={styles.h1}>Sign in</Text>
      <Text>Enter your e-mail, then the 6-digit code sent to it.</Text>
      <TextInput testID="email-input" style={styles.input} value={email} placeholder="you@example.test" keyboardType="email-address" autoCapitalize="none" onChangeText={setEmail} />
      <TouchableOpacity testID="send-code-button" style={styles.button} onPress={send} disabled={busy || email === ''}>
        <Text style={styles.buttonText}>Send code</Text>
      </TouchableOpacity>
      {sent ? <Text>Code sent.</Text> : null}
      <TextInput testID="code-input" style={styles.input} value={code} placeholder="6-digit code" keyboardType="number-pad" onChangeText={setCode} />
      <TouchableOpacity testID="verify-code-button" style={styles.button} onPress={verify} disabled={busy || code === ''}>
        <Text style={styles.buttonText}>Verify</Text>
      </TouchableOpacity>
      {error !== '' ? <Text testID="signin-error-text" style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { padding: 16, gap: 8 },
  h1: { fontSize: 24, fontWeight: 'bold', marginVertical: 8 },
  input: { borderWidth: 1, borderColor: '#999', borderRadius: 4, padding: 8, minWidth: 200 },
  button: { backgroundColor: '#123', borderRadius: 4, padding: 10, alignSelf: 'flex-start' },
  buttonText: { color: '#fff' },
  error: { color: '#a00' },
});
