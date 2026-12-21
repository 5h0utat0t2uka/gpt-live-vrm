default:
  @just --list

runtime:
  nix run .#update-runtimes

lint:
  oxlint --report-unused-disable-directives-severity error

format:
  oxfmt --write '**/*.{js,jsx,ts,tsx,css,json}'

format-check:
  oxfmt --check '**/*.{js,jsx,ts,tsx,css,json}'

prek:
  nix run .#prek
