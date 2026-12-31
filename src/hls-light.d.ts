// hls.js publishes no types for its light build. Its interface is the full build's.
declare module 'hls.js/light' {
	export * from 'hls.js';
	export { default } from 'hls.js';
}
