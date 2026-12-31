# Maintainer: Roy Chuang <roychuang27@users.noreply.github.com>
# Build from this repository checkout: makepkg -si
pkgname=clip_drop
pkgver=0.1.0
pkgrel=1
pkgdesc='Clipboard drop tool with Python backend and web frontend'
arch=(any)
url='https://github.com/roychuang27/clip_drop'
license=('MIT')
depends=('python>=3.10')
makedepends=('bash' 'pnpm')
source=()
sha256sums=()

build() {
    cd "$startdir"
    ./build.sh --prefix "$srcdir/pkgroot/usr"
}

package() {
    install -Dm644 "$startdir/LICENSE" "$pkgdir/usr/share/licenses/$pkgname/LICENSE"
    if [ -d "$srcdir/pkgroot/usr" ]; then
        cp -a "$srcdir/pkgroot/usr/." "$pkgdir/usr/"
    fi
}
