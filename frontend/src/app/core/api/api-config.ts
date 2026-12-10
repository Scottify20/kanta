export let API_URL = 'http://127.0.0.1:8004';

export function setApiPort(port: number): void {
  API_URL = `http://127.0.0.1:${port}`;
}
