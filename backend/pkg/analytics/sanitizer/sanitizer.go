package sanitizer

import (
	"html"
	"reflect"
	"strings"
)

var htmlUnescaper = strings.NewReplacer("&amp;", "&", "&#39;", "'", "&#34;", `"`, "&lt;", "<", "&gt;", ">")

func EscapeStructStrings(v interface{}) {
	mapStructStrings(v, html.EscapeString)
}

func UnescapeStructStrings(v interface{}) {
	mapStructStrings(v, htmlUnescaper.Replace)
}

func mapStructStrings(v interface{}, fn func(string) string) {
	val := reflect.ValueOf(v)
	if val.Kind() != reflect.Ptr || val.IsNil() {
		return
	}
	elem := val.Elem()
	if elem.Kind() != reflect.Struct {
		return
	}
	for i := 0; i < elem.NumField(); i++ {
		field := elem.Field(i)
		switch field.Kind() {
		case reflect.String:
			if field.CanSet() {
				field.SetString(fn(field.String()))
			}
		case reflect.Ptr:
			if !field.IsNil() && field.Elem().Kind() == reflect.String && field.Elem().CanSet() {
				field.Elem().SetString(fn(field.Elem().String()))
			}
		case reflect.Slice:
			if field.Type().Elem().Kind() == reflect.String {
				for j := 0; j < field.Len(); j++ {
					field.Index(j).SetString(fn(field.Index(j).String()))
				}
			}
		}
	}
}

func EscapePropertyMap(props *map[string]interface{}) {
	mapPropertyMap(props, html.EscapeString)
}

func UnescapePropertyMap(props *map[string]interface{}) {
	mapPropertyMap(props, htmlUnescaper.Replace)
}

func mapPropertyMap(props *map[string]interface{}, fn func(string) string) {
	if props == nil || *props == nil {
		return
	}
	mapped := make(map[string]interface{}, len(*props))
	for k, val := range *props {
		mapped[fn(k)] = mapPropertyValue(val, fn)
	}
	*props = mapped
}

func EscapePropertyValue(val interface{}) interface{} {
	return mapPropertyValue(val, html.EscapeString)
}

func mapPropertyValue(val interface{}, fn func(string) string) interface{} {
	switch v := val.(type) {
	case string:
		return fn(v)
	case map[string]interface{}:
		mapped := make(map[string]interface{}, len(v))
		for k, vv := range v {
			mapped[fn(k)] = mapPropertyValue(vv, fn)
		}
		return mapped
	case []interface{}:
		for i, vv := range v {
			v[i] = mapPropertyValue(vv, fn)
		}
		return v
	default:
		return val
	}
}
