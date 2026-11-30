Pod::Spec.new do |s|
  s.name           = 'RiftviewAudio'
  s.version        = '1.0.0'
  s.summary        = 'Audio playback with independent speed and pitch for RiftView'
  s.description    = 'Audio playback with independent speed and pitch, plus embedded metadata and cover art'
  s.license        = 'MIT'
  s.author         = 'RiftView'
  s.homepage       = 'https://github.com/eduardocastellon/RiftView--Remote-File-Browser'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = "**/*.{h,m,swift}"
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
