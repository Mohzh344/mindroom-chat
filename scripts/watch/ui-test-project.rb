# A standalone watchOS UI-test runner. The built app is installed by simctl and opened by bundle ID.
# Usage: ruby ui-test-project.rb <temporary directory> <watchOS version> <loopback control URL>
require 'xcodeproj'

output, version, control = ARGV
name = 'MindRoomWatchUITests'
path = File.join(output, "#{name}.xcodeproj")
source = File.expand_path("../../ios/Watch/#{name}/#{name}.swift", __dir__)
config = File.join(output, 'Control.swift')
File.write(config, "let watchUIControlURL = #{control.inspect}\n")

project = Xcodeproj::Project.new(path)
tests = project.new_target(:ui_test_bundle, name, :watchos, version)
tests.add_file_references([project.new_file(source), project.new_file(config)])
tests.build_configurations.each do |configuration|
  configuration.build_settings.merge!(
    'GENERATE_INFOPLIST_FILE' => 'YES',
    'PRODUCT_BUNDLE_IDENTIFIER' => 'chat.mindroom.watch.uitests',
    'SDKROOT' => 'watchos',
    'SWIFT_VERSION' => '5.0',
    'TARGETED_DEVICE_FAMILY' => '4',
    'USES_XCTRUNNER' => 'YES',
    'WATCHOS_DEPLOYMENT_TARGET' => version
  )
end
project.save
scheme = Xcodeproj::XCScheme.new
scheme.configure_with_targets(nil, tests)
scheme.save_as(path, name, true)
