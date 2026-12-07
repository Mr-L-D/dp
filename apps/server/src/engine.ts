/**
 * 引擎的再导出。
 *
 * 刻意用相对路径指向源码，而不是 `@dp/engine` 包名：
 * Node 的类型擦除不允许在 node_modules 下的文件里发生，
 * 而 npm workspace 会把包链接到 node_modules。用源码路径可以
 * 免构建直接运行（容器里用 Node 24+ 即可），测试也一样。
 */
export * from '../../../packages/engine/src/index.ts';
