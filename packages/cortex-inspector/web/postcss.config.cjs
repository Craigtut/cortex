module.exports = {
  plugins: {
    '@pandacss/dev/postcss': { configPath: __dirname + '/panda.config.ts', cwd: __dirname },
  },
};
