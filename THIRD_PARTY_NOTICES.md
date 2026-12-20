# Сторонние компоненты и лицензии

Исходный код самого LoliCode распространяется по лицензии MIT (см. `LICENSE`).
В репозитории и собранном APK используются сторонние компоненты:

- **OpenCode 1.19.6** (`android/assets/opencode.tgz`) — лицензия MIT,
  https://github.com/sst/opencode. Текст лицензии: `licenses/OpenCode-MIT.txt`.
- **Alpine Linux rootfs** (`android/assets/rootfs.tar.gz`) — собран из пакетов
  Alpine Linux 3.22; каждый пакет распространяется под собственной лицензией
  (MIT, Apache-2.0, GPL, LGPL, BSD и другие). Исходные коды пакетов доступны в
  https://git.alpinelinux.org/aports/ и в метаданных пакетов Alpine.
- **Шрифт Manrope** (`android/assets/real/fonts/manrope-*.woff2`) — SIL Open
  Font License 1.1, The Manrope Project Authors,
  https://github.com/googlefonts/manrope. Текст лицензии:
  `licenses/Manrope-OFL.txt`.
- **Шрифт Unbounded** (`android/assets/real/fonts/unbounded-*.woff2`) — SIL Open
  Font License 1.1, The Unbounded Project Authors,
  https://github.com/googlefonts/unbounded. Текст лицензии:
  `licenses/Unbounded-OFL.txt`.
- **Нативные библиотеки proot** (`android/jniLibs/arm64-v8a/`: `libproot.so`,
  `libprootloader.so`, `libtalloc.so`, `libandroid-shmem.so`) — распространяются
  на условиях их исходных лицензий (PRoot — GPL-2.0+, talloc — LGPL-3.0+,
  libandroid-shmem — см. проект Termux).
- **Логотип и изображения** (`android/assets/real/img/`) — авторские материалы
  проекта LoliCode.

Если вы распространяете изменённую сборку, сохраните эту информацию и
соответствующие тексты лицензий.
