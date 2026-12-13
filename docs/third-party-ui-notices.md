# UI tooling dependency notices

The Astryx core, neutral theme, and CLI use the MIT license. StyleX is MIT-licensed. Keep the license and notice files shipped with all installed packages when redistributing them.

The CLI's transitive browser-compatibility dataset `caniuse-lite` is distributed under Creative Commons Attribution 4.0 International (CC-BY-4.0). The license checker allows this license specifically for that dataset, not for arbitrary packages.

- Project: caniuse-lite, the smaller version of the Can I Use browser support data.
- Attribution: Can I Use contributors; package author Ben Briggs.
- Source: https://github.com/browserslist/caniuse-lite and https://github.com/Fyrd/caniuse
- License: https://creativecommons.org/licenses/by/4.0/
- HomeDash installs the published package unchanged. No dataset modifications are made by this project.
- The complete license text is included at `node_modules/caniuse-lite/LICENSE` in the package's installed location (under pnpm's store in this workspace).

Other added transitive UI/tooling packages use the existing approved licenses or BSD-2-Clause, 0BSD, MIT-0, and CC0-1.0. Their own distribution license/notice files remain authoritative. This document records dependency attribution; it does not claim that a React UI has been built or that Flutter uses these packages.
