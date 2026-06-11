// React 18 + testing-library/react@14 needs this flag set on the global
// before any renderHook/render call. Without it, renderHook throws
// "Should not already be working." from inside React's act() queue.
// See https://github.com/testing-library/react-testing-library/issues/1061
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
