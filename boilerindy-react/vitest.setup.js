import '@testing-library/jest-dom'

// No media query matches under test unless a test stubs its own: theme and
// reduced-motion checks (ThemeContext) read light and full motion, and a page
// with a wide layout (Assignments, min-width: 1024px) reads a narrow screen.
// Always installed: jsdom 31.2 brought its own matchMedia, which answers for
// a 1024px window, so a stub kept only for a jsdom without one turned
// Assignments' narrow-screen tests wide.
if (typeof window !== 'undefined') {
  window.matchMedia = (query) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() {
      return false
    },
  })
}
