package clickhouse

import "math"

const (
	maxJSONDepth = 32
	maxJSONPaths = 200
)

func jsonFitsClickHouse(v map[string]interface{}) bool {
	paths := 0
	var walk func(value interface{}, path string, seen, counted map[string]struct{}, depth int) bool
	leaf := func(path string, seen, counted map[string]struct{}) bool {
		if _, ok := seen[path]; ok {
			return false
		}
		seen[path] = struct{}{}
		if _, ok := counted[path]; !ok {
			counted[path] = struct{}{}
			paths++
		}
		return paths <= maxJSONPaths
	}
	walk = func(value interface{}, path string, seen, counted map[string]struct{}, depth int) bool {
		if depth > maxJSONDepth {
			return false
		}
		switch x := value.(type) {
		case map[string]interface{}:
			for k, item := range x {
				p := k
				if path != "" {
					p = path + "." + k
				}
				if !walk(item, p, seen, counted, depth+1) {
					return false
				}
			}
			return true
		case []interface{}:
			elemPaths := map[string]struct{}{}
			for _, item := range x {
				if !walk(item, "", map[string]struct{}{}, elemPaths, depth+1) {
					return false
				}
			}
		case float64:
			if a := math.Abs(x); a >= 1<<63 && a < 1e21 && x == math.Trunc(x) {
				return false
			}
		}
		if path == "" {
			return true
		}
		return leaf(path, seen, counted)
	}
	return walk(v, "", map[string]struct{}{}, map[string]struct{}{}, 0)
}
