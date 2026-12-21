{
  pkgs,
  git-hooks,
  system,
  runtimes,
  src,
}:

let
  preCommit = git-hooks.lib.${system}.run {
    inherit src;
    package = pkgs.prek;
    hooks = {
      detect-private-keys.enable = true;
      check-merge-conflicts.enable = true;
      check-added-large-files = {
        enable = true;
        args = [ "--maxkb=500" ];
        excludes = [
          "^public/models/avatar\\.vrm$"
          "^docs/gpt-live\\.png$"
        ];
      };
      nixfmt = {
        enable = true;
        package = pkgs.nixfmt;
      };
      node-tests = {
        enable = true;
        name = "node-test";
        entry = "${runtimes.pnpm}/bin/pnpm test";
        files = "^(src|tests)/.*\\.tsx?$";
        pass_filenames = false;
      };

      oxlint = {
        enable = true;
        package = pkgs.oxlint;
        settings.fix = [ "safe" ];
      };

      oxfmt = {
        enable = true;
        package = pkgs.oxfmt;
        after = [ "oxlint" ];
        settings.mode = "write";
        types_or = [
          "javascript"
          "jsx"
          "ts"
          "tsx"
          "css"
          "json"
        ];
      };

      betterleaks = rec {
        enable = true;
        name = "betterleaks";
        package = pkgs.betterleaks;
        entry = "${package}/bin/betterleaks git --pre-commit --redact --staged --verbose";
        pass_filenames = false;
      };
      semgrep = rec {
        enable = true;
        name = "semgrep";
        package = pkgs.semgrep;
        entry = "${package}/bin/semgrep --config=p/default --config=p/typescript --config=p/javascript --config=p/react --metrics=off --error .";
        pass_filenames = false;
      };
      zizmor = {
        enable = true;
        package = pkgs.zizmor;
        args = [
          "--collect=workflows,actions"
          "."
        ];
        files = "^\\.github/(workflows|actions)/.*";
        pass_filenames = false;
      };
    };
  };
in
{
  inherit (preCommit) enabledPackages shellHook;
  prek = pkgs.writeShellApplication {
    name = "prek";
    runtimeInputs = [ preCommit.config.gitPackage ] ++ preCommit.enabledPackages;
    text =
      let
        configDir = pkgs.linkFarm "prek-config" {
          ".pre-commit-config.yaml" = preCommit.config.configFile;
        };
      in
      ''
        exec ${pkgs.lib.getExe preCommit.config.package} run \
          --config ${configDir}/.pre-commit-config.yaml --all-files "$@"
      '';
  };
}
