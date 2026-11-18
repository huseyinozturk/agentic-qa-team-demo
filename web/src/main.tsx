// Entry: reads the config, creates the API client, loads the flags, renders <App/>.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { createApi } from './api.ts';
import { loadFlags } from './flags.ts';
import './styles.css';

const apiUrl = import.meta.env.VITE_API_URL ?? 'http://127.0.0.1:4010';
const buildId = import.meta.env.VITE_BUILD_ID ?? 'dev';
const api = createApi(apiUrl);

// The token lives in the browser, not in api.ts.
const storedToken = localStorage.getItem('tm-token');
if (storedToken) api.setToken(storedToken);

loadFlags(api).then((flags) => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App api={api} flags={flags} buildId={buildId} />
    </StrictMode>,
  );
});
