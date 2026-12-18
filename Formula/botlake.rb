class Botlake < Formula
  desc "Programmable lakes of connected nodes with structured CLI operations"
  homepage "https://github.com/codethread/botlake"
  url "https://github.com/codethread/botlake/archive/refs/tags/v0.6.0.tar.gz"
  sha256 "57c130de2741c28b8cacacbb511b424ec4569d396268eafb64551a81cf9675bd"
  license "MIT"

  depends_on "rust" => :build
  depends_on arch: :arm64
  depends_on :macos
  depends_on "oven-sh/bun/bun"

  resource "dependency-sources" do
    url "https://github.com/codethread/botlake/releases/download/v0.6.0/botlake-v0.6.0-darwin-arm64-sources.tar.gz"
    sha256 "5e156c5a46af12540e3b88f01d3b9d375939d4d2f5e7d5b3d5d3f6cfe5076401"
  end

  deny_network_access! :build

  def install
    sources = buildpath/"dependency-sources"
    resource("dependency-sources").stage sources
    system "bun", "scripts/release/homebrew/build.ts", sources, bin, version.to_s
  end

  service do
    run [opt_bin/"botlake", "start"]
    keep_alive true
    environment_variables PATH: std_service_path_env
    log_path var/"log/botlake.log"
    error_log_path var/"log/botlake.log"
  end

  test do
    versions = %w[botlake bl].map do |command|
      system "/usr/bin/codesign", "--verify", "--strict", bin/command
      output = JSON.parse(shell_output("#{bin}/#{command} --version"))
      assert_equal version.to_s, output.fetch("cli_version")
      assert_equal 1, output.fetch("protocol_version")
      assert_equal "development", output.fetch("cli_build_id")
      output
    end
    assert_equal versions.first, versions.last
    assert_match(/^Usage:$/, shell_output("#{bin}/bl --help"))
    assert_match(/^USAGE$/, shell_output("#{bin}/botlake --help"))
    assert_match "compdef _bl bl", shell_output("#{bin}/bl --completions zsh")
    assert_match "#compdef botlake", shell_output("#{bin}/botlake --completions zsh")
  end
end
