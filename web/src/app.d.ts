// Vite's client types: `import.meta.env` is what carries the build stamp baked
// into the bundle (VITE_BUILD_REVISION / VITE_BUILD_TIME, see the Dockerfile).
/// <reference types="vite/client" />

declare global {
  namespace App {
    // interface Error {}
    // interface Locals {}
    // interface PageData {}
    // interface Platform {}
  }
}

export {};
