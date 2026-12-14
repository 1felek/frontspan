# Frontspan Studio

The Node-only workspace build emits `dist/server.js` and declarations without invoking a browser build. It stages an inert bootstrap in `dist/static` for the packed transport smoke. The actual UI overlay is separately owned and must not be a prerequisite of a CLI build. The native workspace test task runs this package's Node transport tests even when the UI dependencies are absent.
