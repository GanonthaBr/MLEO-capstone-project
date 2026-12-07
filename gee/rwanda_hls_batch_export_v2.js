// ============================================================
// RWANDA HLS EXPORT v2 — robust uploaded-table parsing
//
// REQUIRED IMPORT: FeatureCollection named candidates
//
// Output per candidate:
//   1 GeoTIFF: 12 reflectance bands + 3 validity bands
//   1 metadata CSV
//
// No verified change labels are created.
// Exports go directly to MyDrive.
// ============================================================

var RUN_ID = 'rwanda_hls_v2';
var BATCH_START = 0;
var BATCH_SIZE = 10;

var SIZE = 224;
var SCALE = 30;
var WIDTH = SIZE * SCALE;
var SHORTLIST = 8;
var MIN_JOINT_VALID = 0.90;

var HLS = 'NASA/HLS/HLSS30/v002';
var INPUT = ['B2', 'B3', 'B4', 'B8A', 'B11', 'B12'];
var NAMES = ['blue', 'green', 'red', 'nir', 'swir1', 'swir2'];
var BEFORE = NAMES.map(function(x) { return 'before_' + x; });
var AFTER = NAMES.map(function(x) { return 'after_' + x; });

var taskPairsCreated = 0;
var skipped = [];

Map.setCenter(29.9, -2.0, 8);

print('Run:', RUN_ID);
print('Batch start:', BATCH_START);
print('Batch size:', BATCH_SIZE);
print('Unverified development imagery; no reference labels.');

// ---------- Client-side parsing ----------

function field(properties, name) {
  if (Object.prototype.hasOwnProperty.call(properties, name)) {
    return properties[name];
  }

  // Also tolerate whitespace / BOM / capitalization in headers.
  var keys = Object.keys(properties);
  for (var i = 0; i < keys.length; i++) {
    var clean = keys[i].replace(/^\uFEFF/, '').trim().toLowerCase();
    if (clean === name.toLowerCase()) return properties[keys[i]];
  }
  return null;
}

function numeric(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  var number = Number(value);
  return isFinite(number) ? number : null;
}

function validCoordinates(lon, lat) {
  return lon !== null && lat !== null &&
    lon >= -180 && lon <= 180 &&
    lat >= -90 && lat <= 90;
}

function parseRecord(record) {
  var p = record.properties || {};
  var idValue = field(p, 'candidate_id');

  if (idValue === null || String(idValue).trim() === '') {
    return {error: 'Missing candidate_id'};
  }

  var id = String(idValue).trim();
  var lon = numeric(field(p, 'longitude'));
  var lat = numeric(field(p, 'latitude'));
  var source = 'coordinate_columns';

  if (!validCoordinates(lon, lat)) {
    var geometry = record.geometry;

    if (geometry && geometry.type === 'Point') {
      lon = numeric(geometry.coordinates[0]);
      lat = numeric(geometry.coordinates[1]);
      source = 'uploaded_point_geometry';
    }
  }

  if (!validCoordinates(lon, lat)) {
    // Candidate IDs end with _longitude_latitude.
    var match = id.match(/_(-?\d+(?:\.\d+)?)_(-?\d+(?:\.\d+)?)$/);
    if (match) {
      lon = numeric(match[1]);
      lat = numeric(match[2]);
      source = 'rounded_coordinates_from_candidate_id';
    }
  }

  if (!validCoordinates(lon, lat)) {
    return {id: id, error: 'No usable coordinates in columns, geometry or ID'};
  }

  // Guard against wrong coordinate order or an unrelated table.
  if (lon < 28 || lon > 32 || lat < -4 || lat > 0) {
    return {id: id, error: 'Coordinates outside expected Rwanda vicinity'};
  }

  var cls = numeric(field(p, 'screen_class'));
  if ([0, 2021, 2022, 2023, 2024].indexOf(cls) === -1) {
    return {
      id: id,
      error: 'Missing/invalid screen_class: ' +
        String(field(p, 'screen_class'))
    };
  }

  return {
    id: id,
    lon: lon,
    lat: lat,
    coordinateSource: source,
    cls: cls,
    area: field(p, 'search_area') || 'unknown',
    type: field(p, 'candidate_type') || 'unknown',
    screeningAsset: field(p, 'screening_asset') || 'unknown',
    treeCover: numeric(field(p, 'treecover2000_pct')),
    beforeYear: cls === 0 ? 2021 : cls - 1,
    afterYear: cls === 0 ? 2023 : cls + 1
  };
}

// ---------- Earth Engine image helpers ----------

function validMask(image) {
  var qa = image.select('Fmask');
  var good = qa.bitwiseAnd(30).eq(0)
    .and(qa.rightShift(6).bitwiseAnd(3).neq(3));

  var present = image.select(INPUT)
    .mask().reduce(ee.Reducer.min());

  return good.and(present).rename('valid').unmask(0, false);
}

function collection(point, tile, year) {
  return ee.ImageCollection(HLS)
    .filterBounds(point)
    .filter(ee.Filter.stringStartsWith(
      'system:index', 'T' + tile + '_'
    ))
    .filterDate(
      ee.Date.fromYMD(year, 6, 1),
      ee.Date.fromYMD(year, 10, 1)
    )
    .sort('CLOUD_COVERAGE')
    .limit(SHORTLIST);
}

function rank(images, region, point, crs) {
  return images.map(function(image) {
    image = ee.Image(image);
    var valid = validMask(image);

    var patch = ee.Number(valid.reduceRegion({
      reducer: ee.Reducer.mean(),
      geometry: region,
      crs: crs,
      scale: 120,
      maxPixels: 1e6,
      tileScale: 2
    }).get('valid'));

    var core = ee.Number(valid.reduceRegion({
      reducer: ee.Reducer.mean(),
      geometry: point.buffer(60),
      crs: crs,
      scale: 30,
      maxPixels: 1e5,
      tileScale: 2
    }).get('valid'));

    return image.set({
      selection_score: patch.add(core.multiply(2)),
      core_valid: core
    });
  }).sort('selection_score', false);
}

// ---------- Create the two tasks ----------

function createTasks(c, point, tile, crs, xy) {
  var xmin = Math.floor((xy[0] - WIDTH / 2) / SCALE) * SCALE;
  var ymax = Math.ceil((xy[1] + WIDTH / 2) / SCALE) * SCALE;

  var transform = [SCALE, 0, xmin, 0, -SCALE, ymax];

  var region = ee.Geometry.Rectangle(
    [xmin, ymax - WIDTH, xmin + WIDTH, ymax],
    crs, false
  );

  var exportRegion = ee.Geometry.Rectangle(
    [xmin + 0.01, ymax - WIDTH + 0.01,
     xmin + WIDTH - 0.01, ymax - 0.01],
    crs, false
  );

  var before = ee.Image(rank(
    collection(point, tile, c.beforeYear), region, point, crs
  ).first());

  var after = ee.Image(rank(
    collection(point, tile, c.afterYear), region, point, crs
  ).first());

  var vb = validMask(before).rename('valid_before').clip(region);
  var va = validMask(after).rename('valid_after').clip(region);
  var joint = vb.and(va).rename('joint_valid');
  var masks = vb.addBands(va).addBands(joint);

  var coverage = masks.reduceRegion({
    reducer: ee.Reducer.mean(),
    geometry: region,
    crs: crs,
    crsTransform: transform,
    maxPixels: 1e6,
    tileScale: 4
  });

  var jointFraction = ee.Number(coverage.get('joint_valid'));

  // GEE HLS reflectance is already scaled.
  var beforeReflectance = before.select(INPUT).rename(BEFORE)
    .updateMask(vb);

  var afterReflectance = after.select(INPUT).rename(AFTER)
    .updateMask(va);

  var output = beforeReflectance.addBands(afterReflectance)
    .unmask(-9999, false)
    .addBands(masks)
    .clip(region)
    .toFloat();

  var metadata = ee.Feature(point, {
    run_id: RUN_ID,
    sample_id: c.id,
    search_area: c.area,
    longitude: c.lon,
    latitude: c.lat,
    coordinate_source: c.coordinateSource,

    screen_class: c.cls,
    candidate_type: c.type,
    screening_asset: c.screeningAsset,
    treecover2000_pct: c.treeCover,

    role: 'exploratory_development_only',
    label_status: 'unverified_no_reference_mask',
    ecosystem_status: 'unverified',
    independence_status: 'unchecked_may_overlap',

    requested_before_year: c.beforeYear,
    requested_after_year: c.afterYear,
    search_start_month: 6,
    search_end_month: 9,
    tile: tile,

    before_image_id: ee.String(HLS + '/')
      .cat(ee.String(before.get('system:index'))),
    after_image_id: ee.String(HLS + '/')
      .cat(ee.String(after.get('system:index'))),
    before_date: before.date().format('YYYY-MM-dd'),
    after_date: after.date().format('YYYY-MM-dd'),

    before_valid_fraction: coverage.get('valid_before'),
    after_valid_fraction: coverage.get('valid_after'),
    joint_valid_fraction: jointFraction,
    before_core_valid_fraction: before.get('core_valid'),
    after_core_valid_fraction: after.get('core_valid'),

    numerical_coverage_status: ee.Algorithms.If(
      jointFraction.gte(MIN_JOINT_VALID),
      'coverage_threshold_pass_only',
      'low_coverage_requires_review'
    ),

    selection_method: 'common_tile_cloud_shortlist_then_local_QA_score',
    shortlist_size: SHORTLIST,
    crs: crs,
    grid_xmin: xmin,
    grid_ymax: ymax,
    pixel_size_m: SCALE,
    width: SIZE,
    height: SIZE,
    nodata: -9999,
    reflectance_band_order: BEFORE.concat(AFTER).join('|'),
    validity_band_order: 'valid_before|valid_after|joint_valid'
  });

  var prefix = RUN_ID + '_' + c.id.replace(/[^A-Za-z0-9_-]/g, '_');

  Export.image.toDrive({
    image: output,
    description: prefix + '_pair',
    fileNamePrefix: prefix + '_pair',
    region: exportRegion,
    crs: crs,
    crsTransform: transform,
    maxPixels: 1e8,
    fileFormat: 'GeoTIFF',
    formatOptions: {
      cloudOptimized: true,
      noData: -9999
    }
  });

  Export.table.toDrive({
    collection: ee.FeatureCollection([metadata]),
    description: prefix + '_metadata',
    fileNamePrefix: prefix + '_metadata',
    fileFormat: 'CSV'
  });

  taskPairsCreated += 1;
  print('CREATED two tasks:', c.id, 'tile:', tile);
}

// ---------- Sequential processing ----------

function process(records, index) {
  if (index >= records.length) {
    print('Batch complete.');
    print('Candidate bundles with tasks:', taskPairsCreated);
    print('Total export tasks created:', taskPairsCreated * 2);
    print('Skipped records:', skipped);

    if (taskPairsCreated > 0) {
      print('Open Tasks and start the exports.');
    } else {
      print('No export tasks created. Inspect diagnostics above.');
    }

    print('Next batch offset, after reviewing skips:',
      BATCH_START + records.length);
    return;
  }

  var c = parseRecord(records[index]);

  function next() {
    process(records, index + 1);
  }

  function skip(reason) {
    skipped.push({
      sample_id: c.id || 'unknown',
      reason: String(reason)
    });
    print('SKIPPED:', c.id || 'unknown', reason);
    next();
  }

  if (c.error) {
    skip(c.error);
    return;
  }

  print('Preparing:', c.id);
  print('Coordinate source:', c.coordinateSource);

  var point = ee.Geometry.Point([c.lon, c.lat]);
  var zone = Math.floor((c.lon + 180) / 6) + 1;
  var crs = 'EPSG:' + (32700 + zone);

  var s2 = ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
    .filterBounds(point)
    .filterDate(
      ee.Date.fromYMD(c.beforeYear, 6, 1),
      ee.Date.fromYMD(c.beforeYear, 10, 1)
    )
    .sort('CLOUDY_PIXEL_PERCENTAGE');

  s2.aggregate_array('MGRS_TILE').distinct().evaluate(
    function(tiles, error) {
      if (error || !tiles || tiles.length === 0) {
        skip('Tile lookup: ' + (error || 'no local tiles'));
        return;
      }

      var availability = ee.FeatureCollection(tiles.map(function(tile) {
        var nb = collection(point, tile, c.beforeYear).size();
        var na = collection(point, tile, c.afterYear).size();
        return ee.Feature(null, {
          tile: tile,
          support: nb.min(na)
        });
      })).filter(ee.Filter.gt('support', 0))
        .sort('support', false)
        .limit(1);

      availability.evaluate(function(found, availabilityError) {
        if (availabilityError || !found ||
            !found.features || found.features.length === 0) {
          skip('No common HLS tile: ' +
            (availabilityError || 'no observations in both windows'));
          return;
        }

        var tile = found.features[0].properties.tile;

        point.transform(crs, 1).coordinates().evaluate(
          function(xy, coordinateError) {
            if (coordinateError || !xy) {
              skip('Projection failed: ' + coordinateError);
              return;
            }

            createTasks(c, point, tile, crs, xy);
            next();
          }
        );
      });
    }
  );
}

// ---------- Start ----------

var table = ee.FeatureCollection(candidates);

// Useful diagnostic: reveals actual imported property names
// and whether longitude/latitude became geometry.
print('Imported first feature — diagnostic:', table.first());

table.sort('candidate_id')
  .toList(BATCH_SIZE, BATCH_START)
  .evaluate(function(records, error) {
    if (error) {
      print('Table read failed:', error);
      return;
    }

    if (!records || records.length === 0) {
      print('No records at this batch offset.');
      return;
    }

    print('Candidate records:', records.length);
    print('First record property names:',
      Object.keys(records[0].properties || {}));
    print('First record geometry:', records[0].geometry);

    process(records, 0);
  });
