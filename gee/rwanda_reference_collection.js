// Google Earth Engine Code Editor. Run screen, then scenes, then export.
// Source products: Hansen GFC v1.13, Esri/Impact Observatory, Copernicus S2, NASA HLS S30.
var MODE = 'screen';  // screen | scenes | export
var SEARCH_BOUNDS = [30.28, -2.10, 30.78, -1.35];  // Eastern Rwanda and vicinity.
var PRE_COVER_YEAR = 2024;
var POST_COVER_YEAR = 2025;
var LOSS_YEARS = [2024, 2025];
var SITE = {
  id: 'rwanda_east_001',
  center: null,  // [longitude, latitude] of a reviewed event in Rwanda
  lastIntact: '',  // YYYY-MM-DD, last dated reference showing intact forest
  firstCrop: '',  // YYYY-MM-DD, first dated reference showing agriculture
  beforeWindow: ['', ''],  // inclusive start, exclusive end
  afterWindow: ['', ''],
  beforeIndex: '',  // exact system:index printed in scenes mode
  afterIndex: '',
  referenceEvidence: '',  // link(s) or project path to the dated interpretation
  driveFolder: 'Rwanda_Reference_Pilot'
};

var HLS = ee.ImageCollection('NASA/HLS/HLSS30/v002');
var S2 = ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED');
var CRS = 'EPSG:32736';
var WIDTH = 224;
var PIXEL = 30;
var MIN_VALID = 0.90;

function screen() {
  var area = ee.Geometry.Rectangle(SEARCH_BOUNDS, null, false);
  var hansen = ee.Image('UMD/hansen/global_forest_change_2025_v1_13');
  var recent = hansen.select('lossyear').remap(
    LOSS_YEARS.map(function (year) { return year - 2000; }),
    LOSS_YEARS.map(function () { return 1; }), 0
  ).eq(1);
  var cover = ee.ImageCollection('projects/sat-io/open-datasets/landcover/ESRI_Global-LULC_10m_TS');
  function annual(year) {
    return cover.filterDate(year + '-01-01', (year + 1) + '-01-01').filterBounds(area);
  }
  var before = annual(PRE_COVER_YEAR);
  var after = annual(POST_COVER_YEAR);
  Map.centerObject(area);
  Map.addLayer(recent.selfMask().clip(area), {palette: ['ffb020']}, 'Hansen mapped loss');
  ee.Dictionary({before: before.size(), after: after.size()}).evaluate(function (result, error) {
    if (error || !result || !result.before || !result.after) {
      print('Esri collection unavailable for one or both years. Use the Hansen layer and Esri Land Cover Explorer.', error);
      return;
    }
    var beforeTrees = before.mosaic().eq(2);
    var afterCover = after.mosaic();
    var transition = beforeTrees.and(afterCover.eq(5));
    // Use the Hansen grid for the corroboration layer. Both products are screening proxies.
    var agreement = recent.and(transition);
    var controls = beforeTrees.and(afterCover.eq(2))
      .and(hansen.select('lossyear').eq(0)).and(hansen.select('datamask').eq(1));
    Map.addLayer(transition.selfMask().clip(area), {palette: ['ff50a8']}, 'Mapped trees to crops', false);
    Map.addLayer(agreement.selfMask().clip(area), {palette: ['ff2020']}, 'Corroborated candidates');
    Map.addLayer(controls.selfMask().clip(area), {palette: ['29c463']}, 'Stable tree candidates', false);
  });
}

function buildPatch() {
  if (!SITE.center || SITE.center.length !== 2) {
    throw new Error('Set SITE.center to a candidate longitude and latitude.');
  }
  var center = ee.Geometry.Point(SITE.center).transform(CRS, 1).coordinates().getInfo();
  var west = Math.floor(center[0] / PIXEL) * PIXEL - WIDTH * PIXEL / 2;
  var north = Math.ceil(center[1] / PIXEL) * PIXEL + WIDTH * PIXEL / 2;
  return {
    region: ee.Geometry.Rectangle([west, north - WIDTH * PIXEL, west + WIDTH * PIXEL, north], CRS, false),
    grid: [PIXEL, 0, west, 0, -PIXEL, north]
  };
}

function prepare(image) {
  var reflectance = image.select(['B2', 'B3', 'B4', 'B8A', 'B11', 'B12'],
                                ['blue', 'green', 'red', 'nir', 'swir1', 'swir2']);
  var qa = image.select('Fmask');
  var valid = qa.bitwiseAnd(30).eq(0).and(qa.rightShift(6).bitwiseAnd(3).neq(3))
    .and(reflectance.mask().reduce(ee.Reducer.min())).unmask(0, false).rename('valid');
  return reflectance.addBands(image.select(['SZA', 'SAA'])).updateMask(valid)
    .addBands(valid).toFloat();
}

function fraction(mask, patch) {
  return mask.reduceRegion({
    reducer: ee.Reducer.mean(), geometry: patch.region,
    crs: CRS, crsTransform: patch.grid, maxPixels: 100000
  }).values().get(0);
}

function sceneTable(window, patch) {
  if (!window[0] || !window[1] || window[0] >= window[1]) {
    throw new Error('Enter a start and a later exclusive end in both HLS search windows.');
  }
  var scenes = HLS.filterBounds(patch.region).filterDate(window[0], window[1]).map(function (image) {
    return image.set('clear_fraction', fraction(prepare(image).select('valid'), patch));
  }).sort('clear_fraction', false).limit(20);
  return ee.FeatureCollection(scenes.toList(20).map(function (item) {
    var image = ee.Image(item);
    return ee.Feature(null, {
      scene_index: image.get('system:index'),
      date: image.date().format('YYYY-MM-dd'),
      clear_fraction: image.get('clear_fraction')
    });
  }));
}

function addReview(window, patch, title) {
  var images = S2.filterBounds(ee.Geometry.Point(SITE.center)).filterDate(window[0], window[1])
    .sort('CLOUDY_PIXEL_PERCENTAGE').limit(5);
  var items = images.toList(5);
  images.size().evaluate(function (count, error) {
    if (error) {
      print('Sentinel-2 review query failed: ' + title, error);
      return;
    }
    for (var i = 0; i < count; i++) {
      (function (image) {
        image.date().format('YYYY-MM-dd').evaluate(function (date) {
          var scl = image.select('SCL');
          var clear = scl.eq(4).or(scl.eq(5)).or(scl.eq(6));
          Map.addLayer(image.updateMask(clear).clip(patch.region),
            {bands: ['B4', 'B3', 'B2'], min: 0, max: 3000},
            title + ' Sentinel-2 ' + date, false);
        });
      })(ee.Image(items.get(i)));
    }
  });
}

function findScene(index, title) {
  var matches = HLS.filter(ee.Filter.eq('system:index', index));
  if (matches.size().getInfo() !== 1) {
    throw new Error('Expected one HLS image for ' + title + ': ' + index);
  }
  return ee.Image(matches.first());
}

function exportPair(patch) {
  if (!SITE.lastIntact || !SITE.firstCrop || SITE.lastIntact >= SITE.firstCrop ||
      !SITE.beforeIndex || !SITE.afterIndex || !SITE.referenceEvidence) {
    throw new Error('Set the reference dates, exact HLS indexes and reference evidence.');
  }
  if (typeof stableForest === 'undefined' || typeof conversion === 'undefined') {
    throw new Error('Draw polygon imports named stableForest and conversion.');
  }
  var beforeSource = findScene(SITE.beforeIndex, 'before');
  var afterSource = findScene(SITE.afterIndex, 'after');
  var before = prepare(beforeSource);
  var after = prepare(afterSource);
  var joint = before.select('valid').and(after.select('valid')).rename('joint_valid').toByte();
  // Geometry Imports must be Geometry objects. Multiple polygons may be drawn in either import.
  var stable = ee.FeatureCollection([ee.Feature(stableForest, {label: 0})]);
  var changed = ee.FeatureCollection([ee.Feature(conversion, {label: 1})]);
  var refs = stable.merge(changed).map(function (feature) {
    return feature.set({
      sample_id: SITE.id, last_intact: SITE.lastIntact,
      first_crop: SITE.firstCrop, evidence: SITE.referenceEvidence
    });
  });
  var stableMask = ee.Image(0).byte().paint(stable, 1);
  var changeMask = ee.Image(0).byte().paint(changed, 1);
  var labels = ee.Image(255).byte().where(stableMask.and(joint), 0)
    .where(changeMask.and(joint), 1).rename('label');
  var counts = ee.Image.cat(labels.eq(0).rename('stable_pixels'),
    labels.eq(1).rename('conversion_pixels'), stableMask.and(changeMask).rename('overlap_pixels'))
    .reduceRegion({reducer: ee.Reducer.sum(), geometry: patch.region, crs: CRS,
      crsTransform: patch.grid, maxPixels: 100000});
  var checks = ee.Dictionary({
    before_date: beforeSource.date().format('YYYY-MM-dd'),
    after_date: afterSource.date().format('YYYY-MM-dd'),
    joint_valid_fraction: fraction(joint, patch)
  }).combine(counts);
  Map.addLayer(labels.eq(0).selfMask().clip(patch.region), {palette: ['00aa00']}, 'Stable reference');
  Map.addLayer(labels.eq(1).selfMask().clip(patch.region), {palette: ['cc0011']}, 'Conversion reference');
  checks.evaluate(function (qc, error) {
    if (error || !qc) {
      print('QC computation failed', error);
      return;
    }
    print('Pair QC', qc);
    if (qc.before_date > SITE.lastIntact || qc.after_date < SITE.firstCrop ||
        qc.before_date >= qc.after_date || qc.joint_valid_fraction < MIN_VALID ||
        qc.overlap_pixels !== 0 || !qc.stable_pixels || !qc.conversion_pixels) {
      print('QC failed. No export tasks were created.');
      return;
    }
    function raster(image, role, nodata) {
      var name = SITE.id + '_' + role;
      var params = {image: image, description: name, fileNamePrefix: name,
        folder: SITE.driveFolder, region: patch.region, crs: CRS,
        crsTransform: patch.grid, fileFormat: 'GeoTIFF', maxPixels: 100000};
      if (nodata !== undefined) params.formatOptions = {noData: nodata};
      Export.image.toDrive(params);
    }
    raster(before.unmask(-9999, false), 'before', -9999);
    raster(after.unmask(-9999, false), 'after', -9999);
    raster(joint, 'joint_valid');
    raster(labels, 'labels');
    Export.table.toDrive({collection: refs, description: SITE.id + '_references',
      folder: SITE.driveFolder, fileFormat: 'GeoJSON'});
    var metadata = ee.Feature(null, ee.Dictionary(qc).combine(ee.Dictionary({
      sample_id: SITE.id, before_index: SITE.beforeIndex, after_index: SITE.afterIndex,
      before_asset: beforeSource.id(), after_asset: afterSource.id(),
      hls_collection: 'NASA/HLS/HLSS30/v002', crs: CRS, transform: patch.grid.join(','),
      width: WIDTH, height: WIDTH, last_intact: SITE.lastIntact, first_crop: SITE.firstCrop,
      reference_evidence: SITE.referenceEvidence, evaluation_role: 'development_pilot'
    })));
    Export.table.toDrive({collection: ee.FeatureCollection([metadata]),
      description: SITE.id + '_metadata', folder: SITE.driveFolder, fileFormat: 'CSV'});
  });
}

if (MODE === 'screen') {
  screen();
} else if (MODE === 'scenes' || MODE === 'export') {
  var patch = buildPatch();
  Map.centerObject(patch.region, 13);
  Map.addLayer(ee.Image(0).byte().paint(patch.region, 1, 2).selfMask(),
    {palette: ['ffffff']}, 'Export footprint');
  if (MODE === 'scenes') {
    print('Before HLS candidates', sceneTable(SITE.beforeWindow, patch));
    print('After HLS candidates', sceneTable(SITE.afterWindow, patch));
    addReview(SITE.beforeWindow, patch, 'Before');
    addReview(SITE.afterWindow, patch, 'After');
  } else {
    exportPair(patch);
  }
} else {
  throw new Error('MODE must be screen, scenes or export.');
}
