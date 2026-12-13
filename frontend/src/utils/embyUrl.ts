export type EmbyServerParts = {
  protocol: 'https' | 'http';
  host: string;
  port: number | '';
  /** Path the server is mounted under, e.g. "/ok". Empty for a root install. */
  path: string;
};

/**
 * Splits a server address into the parts the form and the job fields work with.
 *
 * The path is kept: several servers here live under one (https://host:443/ok), and
 * a form that drops it silently points the job at the host root instead — the job
 * still runs and still reports progress, against the wrong endpoint.
 */
export function parseEmbyServerUrl(raw: string | null | undefined): EmbyServerParts {
  const text = (raw ?? '').trim();
  const match = text.match(/^(https?):\/\/([^:/\s]+)(?::(\d+))?(\/.*)?$/i);
  if (!match) {
    // Bare host or something unparseable: keep it as the host rather than losing it
    return {
      protocol: 'https',
      host: text.replace(/^https?:\/\//i, ''),
      port: '',
      path: '',
    };
  }
  const [, proto, host, port, path] = match;
  return {
    protocol: proto.toLowerCase() === 'http' ? 'http' : 'https',
    host,
    port: port ? Number(port) : '',
    // A trailing slash is noise; "/" alone means the root anyway
    path: (path ?? '').replace(/\/+$/, ''),
  };
}

/** The address as it is stored on the job, path included. */
export function formatEmbyServerUrl(parts: EmbyServerParts): string {
  const host = parts.host.trim().replace(/^https?:\/\//i, '');
  if (!host) return '';
  const port = parts.port === '' ? '' : `:${parts.port}`;
  const path = parts.path.trim();
  return `${parts.protocol}://${host}${port}${!path ? '' : path.startsWith('/') ? path : `/${path}`}`;
}
