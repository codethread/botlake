class Botlake < Formula
  desc "Programmable lakes of connected nodes with structured CLI operations"
  homepage "https://github.com/codethread/botlake"
  url "https://github.com/codethread/botlake/archive/refs/tags/v0.5.0.tar.gz"
  sha256 "11d61c954d72a8fd04d97364a082c61edaaafc44d5a5eecccde46eb47e1f822e"
  license "MIT"

  depends_on "rust" => :build
  depends_on arch: :arm64
  depends_on :macos
  depends_on "oven-sh/bun/bun"

  resource "dependency-sources" do
    url "https://github.com/codethread/botlake/releases/download/v0.5.0/botlake-v0.5.0-darwin-arm64-sources.tar.gz"
    sha256 "f5cb3ee6597caa96ea61d990c00e1b8e6e74a6907a76a057cf15902c421a4344"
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
