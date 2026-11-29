// Entry for src/ui/public/vendor/motion/motion.min.js. With gsap@3.15.1 and lenis@1.3.27 installed:
//   bun build docs/brand/build/motion-entry.mjs --minify --format=esm --target=browser --outfile=motion.min.js
// One module file sets the globals the site's js/site.js reads (the UMD builds throw inside a module script).
import { gsap } from "gsap/index.js";
import { ScrollTrigger } from "gsap/ScrollTrigger.js";
import Lenis from "lenis/dist/lenis.mjs";
window.gsap = gsap;
window.ScrollTrigger = ScrollTrigger;
window.Lenis = Lenis;
