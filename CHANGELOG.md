# Changelog

## [1.1.0](https://github.com/ItsJennyFiggy/release-workflows/compare/v1.0.0...v1.1.0) (2026-12-08)


### Features

* **cloudflare:** add reusable Cloudflare Workers deploy workflow and action [PLAT-126] ([#31](https://github.com/ItsJennyFiggy/release-workflows/issues/31)) ([0bfc250](https://github.com/ItsJennyFiggy/release-workflows/commit/0bfc2509fb0fd713eead9839e94a9e500f8fd727))

## 1.0.0 (2026-06-09)


### Features

* **boot-12:** add release-please config and self-release caller workflow ([#5](https://github.com/ItsJennyFiggy/release-workflows/issues/5)) ([790f710](https://github.com/ItsJennyFiggy/release-workflows/commit/790f7105148dc2e8e61d7064854b0cb99997f85d))
* **boot-12:** major-moving-tag action + reusable release workflow ([#4](https://github.com/ItsJennyFiggy/release-workflows/issues/4)) ([8b294e0](https://github.com/ItsJennyFiggy/release-workflows/commit/8b294e068a5fcf49688665cefcf23aba777c8515))


### Bug Fixes

* add --admin flag to bypass required reviewer on release PR ([#10](https://github.com/ItsJennyFiggy/release-workflows/issues/10)) ([17a7f16](https://github.com/ItsJennyFiggy/release-workflows/commit/17a7f16be0e5c3a5c4f0f21a6b511aecb7251d64))
* pass --repo to gh pr merge in reusable workflow context ([#8](https://github.com/ItsJennyFiggy/release-workflows/issues/8)) ([a2bcfcd](https://github.com/ItsJennyFiggy/release-workflows/commit/a2bcfcdcd026f0ff8ee6afe3700b58561706b3ec))
* **security:** mask each PEM key line individually to prevent log exposure ([#7](https://github.com/ItsJennyFiggy/release-workflows/issues/7)) ([addcc9a](https://github.com/ItsJennyFiggy/release-workflows/commit/addcc9a6ee502b7de6ddcd311270e0ea8b30884d))
* use squash merge for release PR auto-merge ([#9](https://github.com/ItsJennyFiggy/release-workflows/issues/9)) ([d4d69d6](https://github.com/ItsJennyFiggy/release-workflows/commit/d4d69d6c948c767857141808a7db89ac24891fb9))
