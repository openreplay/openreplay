const { glob } = require('glob');
const readFile = require('./readFile');

module.exports = (sourcemap_dir_path, js_dir_url) => {
  sourcemap_dir_path = (sourcemap_dir_path + '/').replace(/\/+/g, '/');
  if (js_dir_url[js_dir_url.length - 1] !== '/') {
    // replace will break schema
    js_dir_url += '/';
  }
  return glob('**/*.map', { cwd: sourcemap_dir_path, posix: true }).then(
    (relative_paths) =>
      Promise.all(
        relative_paths.map((relative_path) =>
          readFile(
            sourcemap_dir_path + relative_path,
            js_dir_url + relative_path.slice(0, -4),
          ),
        ),
      ),
  );
};
