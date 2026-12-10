require "json"

package = JSON.parse(File.read(File.join(__dir__, "package.json")))

Pod::Spec.new do |s|
  s.name         = "openreplay-react-native"
  s.version      = package["version"]
  s.summary      = package["description"]
  s.homepage     = package["homepage"]
  s.license      = package["license"]
  s.authors      = package["author"]

  s.platforms    = { :ios => "16.0" }
  s.source       = { :git => "https://github.com/openreplay/openreplay/tracker/tracker-reactnative", :tag => "#{s.version}" }

  s.source_files = "ios/**/*.{h,m,mm,swift}"

  # The iOS SDK ships through Swift Package Manager; React Native 0.75+ adds it to the Pods project.
  unless respond_to?(:spm_dependency, true)
    raise "openreplay-react-native needs React Native 0.75 or newer to install the OpenReplay iOS SDK (Swift Package Manager)."
  end
  spm_dependency(s,
    url: "https://github.com/openreplay/ios-tracker.git",
    requirement: { kind: "exactVersion", version: "1.0.28" },
    products: ["OpenReplay"]
  )

  # Use install_modules_dependencies helper to install the dependencies if React Native version >=0.71.0.
  # See https://github.com/facebook/react-native/blob/febf6b7f33fdb4904669f99d795eba4c0f95d7bf/scripts/cocoapods/new_architecture.rb#L79.
  if respond_to?(:install_modules_dependencies, true)
    install_modules_dependencies(s)
  else
    s.dependency "React-Core"
  end
end
