{
  description = "A flake for a Node.js development environment with pnpm and TypeScript support.";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    flake-utils.url = "github:numtide/flake-utils";
    git-hooks.url = "github:cachix/git-hooks.nix";
  };

  outputs =
    {
      nixpkgs,
      flake-utils,
      git-hooks,
      ...
    }:
    flake-utils.lib.eachDefaultSystem (
      system:
      let
        pkgs = import nixpkgs { inherit system; };
        runtimes = import ./nix/runtimes.nix { inherit pkgs system; };
        preCommit = import ./nix/pre-commit.nix {
          inherit
            pkgs
            git-hooks
            system
            runtimes
            ;
          src = ./.;
        };
      in
      {
        formatter = pkgs.nixfmt;
        checks.oxc =
          pkgs.runCommand "oxc-check"
            {
              nativeBuildInputs = [
                pkgs.just
                pkgs.oxlint
                pkgs.oxfmt
              ];
            }
            ''
              cd ${./.}
              just lint
              just format-check
              touch "$out"
            '';
        packages = {
          update-runtimes = runtimes.update-runtimes;
          prek = preCommit.prek;
        };
        devShells.default = pkgs.mkShell {
          packages = [
            runtimes.nodejs
            runtimes.pnpm
            pkgs.age
            pkgs.just
            pkgs.prek
            pkgs.sops
            pkgs.typescript-language-server
          ]
          ++ preCommit.enabledPackages;
          shellHook = ''
            ${preCommit.shellHook}
            echo "node: $(node -v)"
            echo "pnpm: $(pnpm -v)"
          '';
        };
        devShells.ci = pkgs.mkShell {
          packages = [
            runtimes.nodejs
            runtimes.pnpm
            pkgs.just
            pkgs.oxlint
            pkgs.oxfmt
          ];
        };
      }
    );
}
