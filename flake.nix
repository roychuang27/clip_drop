{
  description = "Clipboard drop tool with Python backend and web frontend";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux", "aarch64-linux", "x86_64-darwin", "aarch64-darwin" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system:
        f (import nixpkgs { inherit system; }));
    in {
      packages = forAllSystems (pkgs: {
        default = pkgs.stdenv.mkDerivation {
          pname = "clip_drop";
          version = "0.1.0";
          src = ./.;
          nativeBuildInputs = with pkgs; [ python3 nodejs ];
          buildInputs = with pkgs; [ python3 ];
          buildPhase = ''
            runHook preBuild
            mkdir -p "$out" "$TMPDIR/home"
            export HOME="$TMPDIR/home"
            ./build.sh --prefix "$out"
            runHook postBuild
          '';
          installPhase = ''
            runHook preInstall
            runHook postInstall
          '';
          meta = {
            description = "Clipboard drop tool with Python backend and web frontend";
            license = pkgs.lib.licenses.mit;
            platforms = pkgs.lib.platforms.all;
            mainProgram = "clip-drop";
          };
        };
      });

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          inputsFrom = [ self.packages.${pkgs.system}.default ];
        };
      });
    };
}
